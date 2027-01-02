# Runs beside the relay, once an hour: deletes everything older than KEEP_DAYS except contact cards,
# also contact requests sent to an email or phone. Agents look back 2 days, so never less than 3.
# When the database nears MAX_DB_MB it keeps 3 days, and restarts the relay at most once a day:
# the file only gets smaller in start.sh.
strfry() { /app/strfry --config=/etc/relay/strfry.conf "$@" 2>/dev/null; }
cd /app/strfry-db || exit 1
once() {
  days=${KEEP_DAYS:-7}
  near=$(($(stat -c %s data.mdb) / 1048576 >= ${MAX_DB_MB:-5120} * 8 / 10))
  [ "$near" = 1 ] && days=3
  [ "$days" -ge 3 ] || days=3
  (cd /app && strfry scan "{\"kinds\":[30417],\"until\":$(($(date +%s) - days * 86400))}") |
    awk '!/\["d","rdv1\/card:/ && match($0, /"id":"[0-9a-f]+"/) {
           ids = ids (n++ ? "," : "") substr($0, RSTART + 5, RLENGTH - 5)
           if (n == 500) { print ids; ids = ""; n = 0 }
         } END { if (n) print ids }' |
    while read -r ids; do (cd /app && strfry delete --filter "{\"ids\":[$ids]}"); done
  if [ "$near" = 1 ] && [ -z "$(find compacted -mmin -1440 2>/dev/null)" ]; then pkill -f 'strfry.conf relay$'; fi
}
[ "$1" = once ] && { once; exit; }
while sleep 3600; do once; done
