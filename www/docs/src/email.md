# E-mail

FF sends your app's e-mail (receipts, confirmations, password resets) **as Amazon SES** does: SES v2's API, which the AWS SDKs and CLI call as they are. Your domains are proved by DNS records, and each message is signed with the domain's DKIM key.

> [!WARNING]
> **On the beta server, no e-mail leaves FF.** Every message is accepted, checked, counted and listed as on a production server, then kept instead of sent. You can build and test the whole flow; your recipients get nothing. That includes the link that proves a single address, so prove a domain instead, by its DNS records. See [the beta's limits](beta.md).

| | FF | Amazon SES |
|---|---|---|
| API | SES v2's: identities, `SendEmail` (simple or raw), `GetAccount`, the suppression list. The rest answers `NotImplemented` | All of SES v2's, and SMTP |
| Senders | Your domains, proved by the DKIM key FF makes them; or addresses, proved by a link | The same |
| The sandbox | A new account sends only to addresses and domains it proved, until FF lets it out | The same, lifted by AWS on request |
| Limits on the beta | 2 domains, 200 recipients a day, 1 a second; 50 recipients and 10 MB a message | The account's quotas |
| Bounces | A hard bounce or a complaint puts the address on the account's suppression list | The same |
| Billing | As SES: per 1,000 recipients and per GB of attachments, in dinars; no free tier | The same, in dollars |

**Port 25 is closed to every function,** as on AWS: mail goes through FF, with its quotas. Ports 465 and 587 stay open, to a mail service of your own, once your account has internet access.

## Prove a domain

```bash
ff email add example.tn
ff email verify example.tn        # looks the records up now
ff email identities               # each domain or address, proved or waiting
```

`ff email add` prints the records to publish at the domain's DNS: the TXT record of its DKIM key, which proves it; the MX and SPF records of its return address, which bring bounces back; and a DMARC record, advised. FF looks for them every minute for 72 hours.

An address alone works too, for a first try: `ff email add me@example.tn` e-mails it a link to follow.

## Send

From a function, nothing to set: its environment has a key, the region and FF's address already.

```js
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
const ses = new SESv2Client({});

export const handler = async (event) => {
  await ses.send(new SendEmailCommand({
    FromEmailAddress: 'orders@example.tn',
    Destination: { ToAddresses: [event.email] },
    Content: {
      Simple: { Subject: { Data: 'Your receipt' }, Body: { Text: { Data: 'Thank you for your order.' } } },
    },
  }));
  return { sent: true };
};
```

```python
import boto3
ses = boto3.client("sesv2")

def lambda_handler(event, context):
    ses.send_email(
        FromEmailAddress="orders@example.tn",
        Destination={"ToAddresses": [event["email"]]},
        Content={"Simple": {
            "Subject": {"Data": "Your receipt"},
            "Body": {"Text": {"Data": "Thank you for your order."}},
        }},
    )
    return {"sent": True}
```

From your machine, for a try:

```bash
ff email send --from orders@example.tn --to me@example.tn --subject Test --text Hello
```

## What became of a message

```bash
ff email messages                 # each recipient: sent, bounced or failed, and why
ff email account                  # in the sandbox or not, and what the account sent of its quotas
ff email suppressions             # the addresses FF no longer sends to
ff email unsuppress someone@example.tn
```

FF keeps the list of messages for 30 days. The console's E-mail page shows the same.

## Moving to Amazon SES

Your domains are proved for SES with SES's own keys, published beside FF's, so both sign during the move; the code stays as it is. `ff export` writes the steps: see [Moving to AWS](moving-to-aws.md).
