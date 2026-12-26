# shellcheck shell=bash
# An e-mail from the server to FF's operator, through the server's own Mailpit, for what runs on a timer and has no one
# to read its journal: the updater (updater/update.sh) and the certificates (certificates/renew.sh) source it.

# operator_mail <settings file> <sender, as "updates"> <subject>: stdin, sent as <sender>@<the operator's domain>. The
# file is the updater's, /data/ff/updater/settings, where server.sh writes mail=, the server's SMTP address, and
# operator=, FF's inbox. Whatever stops the e-mail is said and is no failure: the caller has its own to report.
operator_mail() {
  local smtp operator from
  smtp="$(sed -n 's/^mail=//p' "$1" 2>/dev/null | tail -n 1)" operator="$(sed -n 's/^operator=//p' "$1" 2>/dev/null | tail -n 1)"
  [ -n "$smtp" ] && [ -n "$operator" ] || { echo "no mail or operator in $1: no e-mail"; return 0; }
  from="$2@${operator#*@}"
  {
    printf 'From: FF %s <%s>\nTo: %s\nSubject: %s\nDate: %s\nContent-Type: text/plain; charset=utf-8\n\n' \
      "$2" "$from" "$operator" "FF's development server: $3" "$(date -R)"
    cat
  } | sed 's/$/\r/' | curl -sS --max-time 30 --url "$smtp" --mail-from "$from" --mail-rcpt "$operator" --upload-file - ||
    echo "couldn't e-mail $operator through $smtp"
}
