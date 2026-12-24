# Runs beside the relay, once an hour: deletes messages older than KEEP_DAYS.
# Contact cards stay (they have no "p" tag). Agents look back 2 days, so never less than 3.
strfry() { /app/strfry --config=/etc/relay/strfry.conf "$@" 2>/dev/null; }
once() {
  days=${KEEP_DAYS:-7}
  used=$(df -P /app/strfry-db | awk 'NR == 2 { sub("%", "", $5); print $5 }')
  [ "$used" -gt 85 ] && days=3
  [ "$days" -ge 3 ] || days=3
  strfry scan "{\"kinds\":[30417],\"until\":$(($(date +%s) - days * 86400))}" |
    awk '/\["p","/ && match($0, /"id":"[0-9a-f]+"/) {
           ids = ids (n++ ? "," : "") substr($0, RSTART + 5, RLENGTH - 5)
           if (n == 500) { print ids; ids = ""; n = 0 }
         } END { if (n) print ids }' |
    while read -r ids; do strfry delete --filter "{\"ids\":[$ids]}"; done
}
[ "$1" = once ] && { once; exit; }
while sleep 3600; do once; done
