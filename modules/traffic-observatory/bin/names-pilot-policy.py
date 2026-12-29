"""Build the single, temporary literal command on the trusted control checkout."""
import re

COMMAND = "ghostroute-names-pilot-read"
ROOT = "/tmp/ghostroute-names-pilot"


def read_command(first, boot, boot_id):
    if (type(first) is not int or first % 300 != 60 or not 1_000_000_000 <= first < 2_147_460_000 or
            type(boot) is not int or not 0 < boot < 2_147_460_000 or
            not re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", boot_id)):
        raise ValueError("invalid pilot boundary")
    return f"""set -eu
cd {ROOT}
[ ! -L {ROOT} ] && [ "$(pwd -P)" = "{ROOT}" ] || exit 1
ls -ldn . | awk '$1=="drwx------" && $3==0 {{ok=1}} END{{exit !ok}}'
[ ! -e stop ] && [ ! -L stop ] || exit 1
[ "$(cat /proc/sys/kernel/random/boot_id)" = "{boot_id}" ]
now=$(date +%s)
IFS=' .' read -r up rest </proc/uptime
d=$((now-{first}-(up-{boot})))
[ "$d" -ge -5 ] && [ "$d" -le 5 ] || exit 1
[ "$now" -ge {first-300} ] && [ "$now" -lt {first+18900} ] && [ "$up" -lt {boot+18900} ] || exit 1
ls -ldn export | awk '$1=="-rw-------" && $2==1 && $3==0 && $5>0 && $5<=1048576 {{ok=1}} END{{exit !ok}}'
exec /bin/cat export"""


def overlay(policy, first, boot, boot_id):
    if policy.get("schema_version") != 1 or COMMAND in policy["commands"]:
        raise ValueError("incompatible policy")
    return {**policy, "commands": {**policy["commands"], COMMAND: read_command(first, boot, boot_id)}}
