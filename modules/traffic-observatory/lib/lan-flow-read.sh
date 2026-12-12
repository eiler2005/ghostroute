# Fixed commands shared with the Console router allowlist. No disk fallback.
LAN_FLOW_READ='d=/tmp/ghostroute-lan-flow; f="$d/lan-flow-facts.tsv"; if [ ! -L "$d" ] && [ -d "$d" ]; then set -f; set -- $(ls -ldn "$d"); if [ "$1" = drwx------ ] && [ "$3" = 0 ] && [ ! -L "$f" ] && [ -f "$f" ]; then cat "$f"; fi; fi'
LAN_FLOW_STATUS_READ='d=/tmp/ghostroute-lan-flow; f="$d/lan-flow-facts.status"; if [ ! -L "$d" ] && [ -d "$d" ]; then set -f; set -- $(ls -ldn "$d"); if [ "$1" = drwx------ ] && [ "$3" = 0 ] && [ ! -L "$f" ] && [ -f "$f" ]; then cat "$f"; fi; fi'
