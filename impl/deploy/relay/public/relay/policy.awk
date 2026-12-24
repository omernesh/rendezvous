# strfry write policy: only Rendezvous events (30417 messages and cards, 20417
# connection checks), and a limit per address. One JSON line in, one out.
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
BEGIN { BURST = 240; PER_SECOND = 8 }
{
  id = str("id"); from = str("sourceInfo"); now = systime()
  kind = match($0, /"kind":[0-9]+/) ? substr($0, RSTART + 7, RLENGTH - 7) : ""
  if (kind != "30417" && kind != "20417") { answer("reject", "blocked: this relay only takes Rendezvous events"); next }
  if (split(from, part, ":") > 2) from = part[1] ":" part[2] ":" part[3] ":" part[4]   # IPv6: one home, one limit
  if (++seen % 5000 == 0) for (a in last) if (now - last[a] > BURST / PER_SECOND) { delete last[a]; delete left[a] }
  if (!(from in last)) left[from] = BURST
  else { left[from] += (now - last[from]) * PER_SECOND; if (left[from] > BURST) left[from] = BURST }
  last[from] = now
  if (left[from] < 1) { answer("reject", "rate-limited: too many events, slow down"); next }
  left[from]--
  answer("accept", "")
}
