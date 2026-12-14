#!/usr/bin/env ruby
require_relative '../modules/traffic-observatory/lib/traffic_counters'

def check(values, expected, coverage)
  rows = values.each_with_index.map { |n, i| [Time.utc(2026, 1, 1, 0, i), ['', 'fixture', n.to_s]] }
  result = counter_delta(rows, 1, [2], single_row_as_current: true).fetch('fixture')
  raise "incorrect interval sum" unless result[:values] == [expected]
  raise "incorrect coverage" unless result[:coverage_status] == coverage
end

check([1000], 0, 'baseline_missing')
check([100, 150, 200], 100, 'observed_interval')
check([100, 150, 20, 70], 100, 'reset_gap')
check([100, 100, 100], 0, 'observed_interval')
check([100, 150, 150, 200], 100, 'observed_interval')
start = Time.utc(2026, 1, 1)
sample = lambda do |i, key, *values|
  [start + i * 300, ['', key] + values.map(&:to_s)]
end
wan = [sample.call(0, 'wan0', 100, 200), sample.call(1, 'wan0', 120, 209),
       sample.call(2, 'wan0', 5, 250), sample.call(3, 'wan0', 10, 257)]
lan = [0, 1, 2, 3].flat_map do |i|
  %w[a b].map { |key| sample.call(i, key, *Array.new(9, '0'), key == 'a' ? 100 * i : 11 * i) }
end
result = network_boundary(wan, lan, start, start + 900)
raise 'WAN reset mixed epochs' unless result[:internet].values_at(:status, :total_bytes) == ['partial', 41]
raise 'local counts' unless result[:local].values_at(:status, :total_bytes) == ['observed', 333]
lan[2][1].pop
result = network_boundary(wan.first(1), lan, start, start + 900)
raise 'missing WAN baseline became zero' unless result[:internet][:total_bytes].nil?
raise 'local gap replayed' unless result[:local].values_at(:status, :total_bytes) == ['partial', 133]
quiet = [sample.call(0, 'wan0', 10, 21), sample.call(1, 'wan0', 10, 21)]
raise 'valid quiet period' unless network_boundary(quiet, [], start, start + 300)[:internet][:total_bytes] == 0
quiet << sample.call(1, 'wan0', 500, 300)
raise 'timestamp conflict' unless network_boundary(quiet, [], start, start + 300)[:internet][:total_bytes].nil?
glitch = [sample.call(0, 'wan0', 2000, 1000), sample.call(1, 'wan0', 0, 1600),
          sample.call(2, 'wan0', 2500, 1700), sample.call(3, 'wan0', 2550, 1750)]
raise 'failed interface read became a lifetime delta' unless network_boundary(glitch, [], start, start + 900)[:internet][:total_bytes] == 100
puts 'counter interval tests passed'
