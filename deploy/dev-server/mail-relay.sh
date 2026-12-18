# shellcheck shell=bash
# FF's own mail, sent for real (README.md): the mailbox through which the server's Mailpit sends FF's own e-mails on,
# from the file install.sh carries to /data/ff/secrets/mail-relay (FF_MAIL_RELAY=<file>), one setting a line:
#   host=smtp.mail.ovh.net
#   port=465
#   security=tls                  tls: TLS from the connection's first byte, as port 465 takes it; starttls, as 587
#   user=no-reply@ffunc.cloud     the mailbox's login, and its password
#   password=<the mailbox's>
#   from=no-reply@ffunc.cloud     every e-mail's sender once sent on, its From and its envelope's: the mailbox's own
# Lines starting with # and empty ones are skipped. Mailpit keeps every e-mail, and sends on those to anyone but the
# server's own names (<domain> and below) and those kept for examples and tests (example.com, .test and the like),
# which the smoke test, the status page's probe and the operator's alerts write to. With no file, it sends none on.
# server.sh and hack/test-mail-relay.sh source it.

# mail_relay_env <file, or nothing> <the server's domain>: the lines of /data/ff/.env that docker-compose.yml gives
# Mailpit; with no file, its relay off. A file it can't use fails, naming the line or the setting, never the password,
# and prints nothing.
mail_relay_env() {
  local file=$1 domain=$2 line number=0 host='' port='' security='' user='' password='' from='' problem=''
  if [ -z "$file" ] || [ ! -e "$file" ]; then
    echo FF_MAIL_RELAY_ALL=false
    return 0
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    number=$((number + 1))
    case "$line" in
      host=*) host="${line#host=}" ;;
      port=*) port="${line#port=}" ;;
      security=*) security="${line#security=}" ;;
      user=*) user="${line#user=}" ;;
      password=*) password="${line#password=}" ;;
      from=*) from="${line#from=}" ;;
      '' | '#'*) ;;
      *)
        echo "mail-relay: line $number of $file is none of host=, port=, security=, user=, password= and from=" >&2
        return 1
        ;;
    esac
  done <"$file"
  # Compose reads a value between single quotes in the .env file as it is: anything but a quote, on one line.
  if ! [[ "$host" =~ ^[A-Za-z0-9.-]+$ ]]; then problem="host= is not a server's name"
  elif ! [[ "$port" =~ ^[0-9]{1,5}$ ]] || [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then problem="port= is not a port"
  elif [ "$security" != tls ] && [ "$security" != starttls ]; then problem="security= is neither tls nor starttls"
  elif [ -z "$user" ] || [[ "$user" == *"'"* ]]; then problem="user= is empty or holds a single quote"
  elif [ -z "$password" ] || [[ "$password" == *"'"* ]]; then problem="password= is empty or holds a single quote"
  elif ! [[ "$from" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$ ]]; then problem="from= is not an e-mail address"
  elif ! [[ "$domain" =~ ^[A-Za-z0-9.-]+$ ]]; then problem="the server's domain, $domain, is not a name"
  fi
  if [ -n "$problem" ]; then
    echo "mail-relay: in $file, $problem" >&2
    return 1
  fi
  local tls=false starttls=false
  if [ "$security" = tls ]; then tls=true; else starttls=true; fi
  # Not sent on: an address at the server's own domain or below it, or at a name kept for examples and tests (RFC
  # 2606, RFC 6761). Go's regular expressions, as Mailpit's: \z is the text's end, so that the file holds no dollar.
  local blocked="(?i)@([a-z0-9-]+\\.)*(${domain//./\\.}|example\\.(com|net|org)|example|test|invalid|localhost)\\z"
  printf '%s\n' FF_MAIL_RELAY_ALL=true "FF_MAIL_RELAY_HOST=$host" "FF_MAIL_RELAY_PORT=$port" "FF_MAIL_RELAY_TLS=$tls" \
    "FF_MAIL_RELAY_STARTTLS=$starttls" "FF_MAIL_RELAY_USER='$user'" "FF_MAIL_RELAY_PASSWORD='$password'" \
    "FF_MAIL_RELAY_FROM='$from'" "FF_MAIL_RELAY_BLOCKED='$blocked'"
}
