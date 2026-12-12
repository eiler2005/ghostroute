#!/bin/bash

set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

ruby - "${PROJECT_ROOT}" <<'RUBY'
project_root = ARGV.fetch(0)

init_templates = [
  "ansible/roles/singbox_client/templates/S99singbox.j2",
  "ansible/roles/dnscrypt_proxy/templates/S09dnscrypt-proxy2.j2",
  "ansible/roles/channel_b_home_relay/templates/S99xray-channel-b-home.j2",
  "ansible/roles/channel_d_naiveproxy/templates/S99caddy-channel-d-naiveproxy.j2"
]

def fail!(message)
  warn "router init static test: #{message}"
  exit 1
end

init_templates.each do |relative_path|
  path = File.join(project_root, relative_path)
  src = File.read(path)

  fail!("#{relative_path} missing pid_is_live") unless src.include?("pid_is_live()")
  fail!("#{relative_path} missing zombie-state rejection") unless src.include?("*Z*) return 1 ;;")
  if src.include?("LOCKDIR=")
    fail!("#{relative_path} must record a lock owner") unless src.include?("printf '%s\\n' \"$$\" > \"$LOCKDIR/pid\"")
    fail!("#{relative_path} must recover a stale lock") unless src.include?("A reboot or killed init script can leave this mkdir lock behind")
    fail!("#{relative_path} must preserve a lock with a live owner") unless src.include?('kill -0 "$owner" 2>/dev/null && return 1')
  end
  fail!("#{relative_path} must check process existence only inside pid_is_live") unless src.include?('kill -0 "$pid"')
  ownership = {
    "S99xray-channel-b-home.j2" => ["owned_pid", "-config"],
    "S99caddy-channel-d-naiveproxy.j2" => ["owns_process", "--config"]
  }[File.basename(relative_path)]
  if ownership
    check, flag = ownership
    owner = src[/^#{check}\(\) \{.*?^\}/m].to_s
    fail!("#{relative_path} must check liveness and process ownership") unless owner.include?('pid_is_live "$1" || return 1') &&
      owner.include?('/proc/$1/cmdline') && owner.include?(%Q{"$BIN" run #{flag} "$CONFIG"})
    fail!("#{relative_path} start/status must use the ownership check") unless src[/^start\(\) \{.*?^\}/m].to_s.include?(%Q{#{check} "$PID"}) &&
      src.include?(%Q{#{check} "$PID" && echo "running"})
  else
    fail!("#{relative_path} start/status must use pid_is_live") unless src.include?('pid_is_live "$PID"')
  end
  fail!("#{relative_path} must not trust raw pidfile kill -0") if src.match?(/kill -0 "\$\(cat "\$PIDFILE"/)
  fail!("#{relative_path} must not trust raw unquoted pidfile kill -0") if src.match?(/kill -0 \$\(cat "\$PIDFILE"/)
end

puts "router init static tests passed"
RUBY
