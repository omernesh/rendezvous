# The relay's start: makes a large database file as small as its content, then runs the relay and the hourly cleanup.
db=/app/strfry-db
rm -f $db/compact.tmp
if [ -f $db/data.mdb ] && [ $(($(stat -c %s $db/data.mdb) / 1048576)) -ge $((${MAX_DB_MB:-5120} * 8 / 10)) ] &&
  [ -z "$(find $db/compacted -mmin -1440 2>/dev/null)" ]; then
  touch $db/compacted
  if /app/strfry --config=/etc/relay/strfry.conf compact $db/compact.tmp; then mv $db/compact.tmp $db/data.mdb; else rm -f $db/compact.tmp; fi
fi
sh /etc/relay/prune.sh &
exec /app/strfry --config=/etc/relay/strfry.conf relay
