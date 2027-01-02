# strfry write policy: only Rendezvous events (30417 messages and cards, 20417 connection checks),
# limits per address, and a ceiling for the database. One JSON line in, one out.
# A quote inside a JSON string is escaped, so "kind":, "id":" and "sourceInfo":" only match real keys.
function str(key,   v) {
  if (!match($0, "\"" key "\":\"[^\"]*\"")) return ""
  v = substr($0, RSTART, RLENGTH)
  return substr(v, length(key) + 5, length(v) - length(key) - 5)
}
function answer(action, msg) {
  printf "{\"id\":\"%s\",\"action\":\"%s\",\"msg\":\"%s\"}\n", id, action, msg
  fflush()
}
# IPv6: one home, one limit, so only the first four groups count. "::" stands for the groups left out.
function home(ip,   half, a, b, na, nb, i, out) {
  if (ip !~ /:/) return ip
  if (ip ~ /\./) { sub(/.*:/, "", ip); return ip }
  split(ip, half, "::")
  na = split(half[1], a, ":"); nb = split(half[2], b, ":")
  if (ip ~ /::/) { for (i = 8; i > 8 - nb; i--) a[i] = b[i - 8 + nb]; for (i = na + 1; i <= 8 - nb; i++) a[i] = "0" }
  for (i = 1; i <= 4; i++) { sub(/^0+/, "", a[i]); out = out tolower(a[i]) ":" }
  return out
}
# A bucket per address and thing: holds "burst", refills "rate" a second.
function room(what, cost, burst, rate,   k) {
  k = what " " from
  if (!(k in last)) left[k] = burst
  else { left[k] += (now - last[k]) * rate; if (left[k] > burst) left[k] = burst }
  last[k] = now
  return left[k] >= cost
}
function full(   cmd, size) {
  if (now - checked < 10) return isfull
  checked = now; cmd = "stat -c %s /app/strfry-db/data.mdb"
  if ((cmd | getline size) > 0) isfull = size >= max
  close(cmd)
  return isfull
}
BEGIN { max = (ENVIRON["MAX_DB_MB"] ? ENVIRON["MAX_DB_MB"] : 5120) * 1048576 }
{
  id = str("id"); from = home(str("sourceInfo")); now = systime()
  kind = match($0, /"kind":[0-9]+/) ? substr($0, RSTART + 7, RLENGTH - 7) : ""
  if (kind != "30417" && kind != "20417") { answer("reject", "blocked: this relay only takes Rendezvous events"); next }
  if (kind == "30417" && full()) { answer("reject", "error: this relay is full, try another one"); next }
  if (++seen % 5000 == 0) for (k in last) if (now - last[k] > 3600) { delete last[k]; delete left[k] }
  card = /\["d","rdv1\/card:/   # kept for good, so few of them
  ok = room("events", 1, 240, 8) + room("bytes", length($0), 8388608, 16384) + (card ? room("cards", 1, 60, 1 / 60) : 1)
  if (ok < 3) { answer("reject", "rate-limited: too much at once, slow down"); next }
  left["events " from]--; left["bytes " from] -= length($0); if (card) left["cards " from]--
  answer("accept", "")
}
