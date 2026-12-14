# frozen_string_literal: true

require 'time'

# A read-only, per-source starting sample. Never use a lifetime counter as
# traffic or silently fall back to pre-reset history on a configuration error.
class TrafficOrigin
  attr_reader :cutoff

  COUNTERS = {
    'interface-counters.tsv' => [[4], 2..3],
    'lan-device-counters.tsv' => [[9, 11, 12], 3..8],
    'mobile-reality-counters.tsv' => [[5], 3..4]
  }.freeze
  MAX_BYTES = 4 * 1024 * 1024

  def initialize
    @directory = ENV['GHOSTROUTE_TRAFFIC_ORIGIN_DIR']
    return unless @directory

    invalid unless @directory.start_with?('/') && File.expand_path(@directory) == @directory
    directory = File.lstat(@directory)
    invalid unless directory.directory? && trusted?(directory)
    stamp = read_file('cutoff.txt').delete_suffix("\n")
    invalid unless stamp.match?(/\A\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\z/)
    @cutoff = Time.iso8601(stamp)
    invalid unless @cutoff.utc.iso8601 == stamp
    @samples = {}
    COUNTERS.each do |name, (widths, counters)|
      rows = @samples[name] = {}
      read_file(name).each_line(chomp: true) do |line|
        parts = line.split('|', -1)
        invalid unless widths.include?(parts.size) && !parts[1].strip.empty?
        invalid if parts.size == 12 && !parts[11].match?(/\A\d+\z/)
        invalid if rows.key?(parts[1]) || !parts[counters].all? { |s| s.match?(/\A\d+\z/) }
        raw = parts[0]
        invalid unless raw.match?(/\A\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)\z/)
        ts = Time.iso8601(raw)
        invalid unless ts >= cutoff && ts.strftime('%Y-%m-%dT%H:%M:%S') == raw[0, 19]
        rows[parts[1]] = [ts, parts]
      end
    end
    invalid if @samples.fetch('interface-counters.tsv').empty?
  rescue SystemCallError, ArgumentError, EncodingError
    invalid
  end

  def window_start(from, to)
    cutoff && cutoff > from ? [cutoff.getlocal(from.utc_offset), to].min : from
  end

  def each_counter(path, parser)
    initial = cutoff ? @samples.fetch(File.basename(path)) : {}
    # The initial row can only be an interval's left endpoint. Preserve the
    # original line numbers for all emitted right endpoints and diagnostics.
    initial.each_value { |ts, parts| yield ts, parts, -1 }
    File.foreach(path).with_index do |line, index|
      next if line.strip.empty?

      parts = line.chomp.split('|', -1)
      ts = parser.call(parts[0])
      next if cutoff && ts && ts <= (initial.dig(parts[1], 0) || cutoff)

      yield ts, parts, index
    end
  end

  private

  def trusted?(stat)
    [0, Process.euid].include?(stat.uid) && (stat.mode & 0o022).zero?
  end

  def read_file(name)
    path = File.join(@directory, name)
    invalid unless File.lstat(path).file?
    File.open(path, File::RDONLY | File::NOFOLLOW | File::NONBLOCK) do |file|
      stat = file.stat
      invalid unless stat.file? && trusted?(stat) && stat.size <= MAX_BYTES
      text = file.read(MAX_BYTES + 1)
      return '' unless text
      text.force_encoding('UTF-8')
      invalid if text.bytesize > MAX_BYTES || !text.valid_encoding? || text.match?(/[\x00-\x09\x0b-\x1f\x7f]/)
      text
    end
  end

  def invalid
    abort 'Invalid traffic origin. Check the directory, permissions, cutoff and counter snapshots.'
  end
end
