# frozen_string_literal: true

require 'date'
require 'time'

def parse_time(value)
  Time.strptime(value.to_s, '%Y-%m-%dT%H:%M:%S%z')
rescue ArgumentError
  nil
end

def delta(current, base)
  current = current.to_i
  base = base.to_i
  current >= base ? current - base : current
end

def period_range(arg, now = Time.now)
  today = Date.today
  case arg
  when '', 'today', 'current', 'current-day'
    start_date = today
    label = 'today'
    days = 1
  when 'yesterday'
    start_date = today - 1
    label = 'yesterday'
    days = 1
  when 'week'
    start_date = today - 6
    label = 'last 7 days'
    days = 7
  when 'month'
    start_date = today - 29
    label = 'last 30 days'
    days = 30
  when /\A\d{4}-\d{2}-\d{2}\z/
    start_date = Date.iso8601(arg)
    label = arg
    days = 1
  else
    warn "Unknown period '#{arg}', falling back to today"
    start_date = today
    label = 'today'
    days = 1
  end

  start_time = Time.new(start_date.year, start_date.month, start_date.day, 0, 0, 0, now.utc_offset)
  end_date = start_date + days
  end_time = Time.new(end_date.year, end_date.month, end_date.day, 0, 0, 0, now.utc_offset)
  [label, start_time, end_time]
end

def rows_in_period(path, start_time, end_time, include_end: false)
  rows = []
  return rows unless File.exist?(path)

  File.foreach(path) do |line|
    parts = line.strip.split('|', -1)
    next if parts.empty?
    ts = parse_time(parts[0])
    next unless ts
    next if ts < start_time
    next if include_end ? ts > end_time : ts >= end_time

    rows << [ts, parts]
  end
  rows
end

def counter_delta(rows, key_index, value_indexes, single_row_as_current: false)
  by_key = Hash.new { |hash, key| hash[key] = [] }
  rows.each do |ts, parts|
    key = parts[key_index]
    next if key.nil? || key.empty?

    by_key[key] << [ts, parts]
  end

  result = {}
  by_key.each do |key, key_rows|
    sorted = key_rows.sort_by(&:first)
    first = sorted.first[1]
    last = sorted.last[1]
    # A lone lifetime sample has no window baseline. A decrease does not prove
    # an epoch restart: count only subsequent non-negative observed increments.
    resets = 0
    values = value_indexes.map do |idx|
      sorted.each_cons(2).sum do |previous, current|
        difference = current[1][idx].to_i - previous[1][idx].to_i
        resets += 1 if difference < 0
        [difference, 0].max
      end
    end
    result[key] = {
      first_ts: sorted.first[0],
      last_ts: sorted.last[0],
      row_count: sorted.length,
      first: first,
      last: last,
      values: values,
      coverage_status: sorted.length < 2 ? 'baseline_missing' : resets > 0 ? 'reset_gap' : 'observed_interval',
      reset_components: resets
    }
  end
  result
end

# A public address can change owner. Keep only consecutive observations
# for the same profile, even when a previous owner reappears later.
def home_profile_deltas(rows)
  series = {}
  rows.group_by { |_, parts| parts[1] }.each do |ip, samples|
    next unless ip.to_s.match?(/\A(?:\d{1,3}\.){3}\d{1,3}\z/) && ip.split('.').all? { |part| part.to_i <= 255 }

    previous = nil
    run = 0
    samples.sort_by(&:first).each do |ts, parts|
      unless parts.length == 5 && parts[3, 2].all? { |value| value.match?(/\A\d+\z/) }
        previous = nil
        next
      end
      label = parts[2].to_s
      label = "remote:#{ip}" if label.empty? || label.include?('+') || label == 'unknown-mobile-source'
      run += 1 unless previous && previous[0] < ts && previous[1] == label
      previous = [ts, label]
      (series[[ip, run]] ||= []) << [ts, [parts[0], ip, label, parts[3], parts[4]]]
    end
  end
  series.transform_values { |samples| counter_delta(samples, 1, [3, 4]).values.first }
end

def window_for(rows)
  return 'n/a (no samples in period)' if rows.empty?

  sorted = rows.sort_by(&:first)
  "#{sorted.first[0].strftime('%Y-%m-%dT%H:%M:%S%z')} -> #{sorted.last[0].strftime('%Y-%m-%dT%H:%M:%S%z')}"
end

# Independent measurement points. The bridge and radio counters also carry
# Internet traffic. Only the source-side LAN -> LAN RETURN counts a local packet.
def network_boundary(interface_rows, lan_rows, start_time, end_time)
  wan_rows = interface_rows.select { |_, parts| parts[1] == 'wan0' }
  {
    internet: boundary_increments(wan_rows, [2, 3], start_time, end_time),
    local: boundary_increments(lan_rows, [11], start_time, end_time)
  }
end

def boundary_increments(rows, columns, start_time, end_time)
  totals = Array.new(columns.length, 0)
  first = last = nil
  gap = false
  previous = {}
  previous_ts = nil
  rows.group_by(&:first).sort_by(&:first).each do |ts, samples|
    current = {}
    samples.each do |_, parts|
      key = parts[1]
      values = parts.values_at(*columns)
      # A conflicting same-time reading, old row without a local counter,
      # or malformed row breaks this key's chain. Never use a zero baseline.
      if key.to_s.empty? || values.any? { |s| !s.to_s.match?(/\A\d+\z/) } ||
         (current.key?(key) && current[key] != values.map(&:to_i))
        current[key] = nil
        gap = true
      else
        current[key] = values.map(&:to_i)
      end
    end
    if previous_ts
      gap = true unless previous.keys.sort == current.keys.sort
      current.each do |key, values|
        next unless values && previous[key]

        diff = values.zip(previous[key]).map { |right, left| right - left }
        if diff.any?(&:negative?)
          gap = true
          # Older firmware scripts could store 0 when a sysfs read failed.
          # Do not let the next valid lifetime reading follow a fake reset.
          current[key] = nil if columns.length == 2 && values.include?(0)
          next
        end
        first ||= previous_ts
        last = ts
        diff.each_with_index { |amount, index| totals[index] += amount }
      end
    end
    previous, previous_ts = current, ts
  end
  # Allow the router's snapshot job a little scheduling jitter at midnight.
  gap = true if first && (first - start_time > 120 || end_time - last > 120)
  status = first ? (gap ? 'partial' : 'observed') : 'unavailable'
  result = { status: status, from: first&.iso8601, to: last&.iso8601, total_bytes: first && totals.sum }
  result.merge!(rx_bytes: first && totals[0], tx_bytes: first && totals[1]) if columns.length == 2
  result
end

def load_device_metadata_map(path)
  metadata = {}
  return metadata if path.nil? || path.empty? || !File.exist?(path)

  File.foreach(path) do |line|
    next if line.strip.empty? || line.lstrip.start_with?('#')

    key, label = line.chomp.split('|', -1).map { |part| part.to_s.strip }
    next if key.nil? || key.empty?
    next if label.nil? || label.empty?

    metadata[key] = label
  end
  metadata
end
