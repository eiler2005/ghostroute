# frozen_string_literal: true

require 'coverage'
require 'tmpdir'
Coverage.start
require_relative 'test-traffic-counter-intervals'
require_relative '../modules/traffic-observatory/lib/traffic_origin'
require_relative '../modules/traffic-observatory/lib/traffic_measurements'

# No channel may acquire bytes just because an app connection shares its key.
start = Time.utc(2026, 1, 1)
stamp = (start + 300).iso8601
base = { 'sample_id' => 'same', 'client_key' => 'same', 'ts' => stamp, 'bytes_up' => 3, 'bytes_down' => 7 }
input = {
  'lan_device_route_deltas' => [base.merge('interval_start_utc' => start.iso8601, 'total_bytes' => 10,
                                          'vpn_bytes' => 7, 'direct_bytes' => 3), base],
  'home_reality_samples' => [base.merge('total_bytes' => 10, 'client_label' => 'fixture')],
  'isolated_channel_samples' => %w[anyT Snell Amn D].map { |lane| base.merge('channel' => lane) }
}
facts = TrafficMeasurements.counter_facts(input, stamp)
raise 'missing or merged channel counters' unless facts.map { |f| f['fact_id'] }.uniq.length == 6 && facts.length == 6
raise 'inferred a destination' unless facts.all? { |f| f['destination'].empty? && f['bytes'] == 10 }
raise 'invalid counter accepted' if TrafficMeasurements.counter_fact(base.merge('channel' => 'D', 'bytes_up' => -1), :isolated, stamp)
raise 'bad route split' unless facts.first['route'] == 'Mixed'
raise 'bad split must stay unknown' unless TrafficMeasurements.split(10, 7, 7, 0) == [10, 0, 0, 10, true]
values, resets = TrafficMeasurements.increments({ up: 8, down: 3 }, { up: 2, down: 9 }, [:up, :down])
raise 'counter reset' unless values == [0, 6] && resets == [:up]

TrafficMeasurements::CHANNELS.each do |lane|
  event = { 'channel' => lane, 'measurement_role' => 'detail', 'client_key' => 'same',
            'destination' => 'fixture.example.invalid', 'evidence_level' => 'proxy_connection_event' }
  raise 'LAN scope leak' unless TrafficMeasurements.lan_route_event?(event) == (lane == 'Home Wi-Fi/LAN')
  facts << event
end
facts.each { |fact| TrafficMeasurements.annotate!(fact) }
totals = TrafficMeasurements.channel_coverage(facts)
raise 'lane omitted' unless totals.keys == TrafficMeasurements::CHANNELS
totals.each do |lane, row|
  expected = ['Channel B', 'Channel C', 'Channel M'].include?(lane) ? 0 : 10
  raise 'cross-lane volume' unless row['volume_bytes'] == expected
  raise 'connection replay' unless row.values_at('detail_samples', 'connection_events', 'destination_status') == [1, 1, 'observed']
  raise 'unobserved volume became a sample' unless (row['volume_status'] == 'observed') == expected.positive?
end

# A midnight origin contributes a baseline only. A replay of it cannot count twice.
Dir.mktmpdir do |dir|
  ENV['GHOSTROUTE_TRAFFIC_ORIGIN_DIR'] = dir
  baseline = "#{start.iso8601}|fixture|100|100"
  File.write(File.join(dir, 'cutoff.txt'), start.iso8601)
  TrafficOrigin::COUNTERS.each_key { |name| File.write(File.join(dir, name), '') }
  name = 'interface-counters.tsv'
  File.write(File.join(dir, name), baseline)
  origin = TrafficOrigin.new
  raise 'origin cutoff' unless origin.window_start(start - 60, start + 60) == start
  Dir.mkdir(File.join(dir, 'data'))
  path = File.join(dir, 'data', name)
  File.write(path, "#{baseline}\n#{stamp}|fixture|112|115\n")
  rows = []
  origin.each_counter(path, method(:parse_time)) { |ts, parts, index| rows << [ts, parts, index] }
  raise 'replayed baseline' unless rows.map(&:last) == [-1, 1]
  raise 'baseline counted as volume' unless counter_delta(rows, 1, [2, 3])['fixture'][:values] == [12, 15]
  raise 'exclusive upper bound' unless rows_in_period(path, start, start + 300).size == 1
  raise 'inclusive upper bound' unless rows_in_period(path, start, start + 300, include_end: true).size == 2
  %w[today yesterday week month 2026-01-01].zip([1, 1, 7, 30, 1]).each do |period, days|
    _, first, last = period_range(period, start)
    raise 'window length' unless last - first == days * 86_400
  end
end

results = Coverage.result
files = Dir[File.expand_path('../modules/traffic-observatory/lib/*.rb', __dir__)]
lines = files.flat_map { |path| results.fetch(path).compact }
hits = lines.count(&:positive?)
puts "Traffic accounting Ruby lines #{hits} / #{lines.length}"
abort 'Ruby coverage below 80%' if lines.empty? || hits * 100 < 80 * lines.length
