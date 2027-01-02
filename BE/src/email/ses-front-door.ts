import { Injectable } from '@nestjs/common';
import { IncomingMessage } from 'node:http';
import { AwsEndpoint } from '../common/aws-endpoint';
import { AwsFrontDoor, DoorAnswer } from '../common/aws-front-door';
import { BodyRefusals, readBody, requestTarget } from '../common/http-request';
import { reachesMail } from '../storage/key-reach';
import { KeyUses } from '../storage/key-uses.service';
import { activeAccount, keyActor, signedKey } from '../storage/signed-key';
import { StorageDirectory } from '../storage/storage-directory.service';
import { EmailIdentitiesService } from './email-identities.service';
import { SesError, accessDenied, badRequest, internalFailure, requestTooLarge } from './ses-error';
import { SesOperations } from './ses-operations';
import { SES } from './ses-signature';

/** The most a request's body holds: a raw message of 10 MB, SES's, in base64, and its JSON around it. */
const MAX_BODY_BYTES = 14 * 1024 * 1024;

const BODY_REFUSALS: BodyRefusals = { tooLarge: requestTooLarge, incomplete: () => badRequest('The client went before its request ended.') };

/** An answer in SES v2's REST JSON protocol. */
const json = (status: number, document: unknown, headers: Record<string, string> = {}): DoorAnswer => ({ status, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(document) });
const refused = (error: SesError): DoorAnswer => json(error.status, error.document(), { 'x-amzn-errortype': error.errorType() });

/** A page of the address's link: a sentence in French, then in English. */
const page = (title: string, french: string, english: string): string =>
  `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title></head>` +
  `<body style="font-family:system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem;line-height:1.5"><h1 style="font-size:1.25rem">${title}</h1><p>${french}</p><p lang="en">${english}</p></body></html>`;
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * The SES endpoint (ADR 0012): a server of its own, on FF_SES_PORT, which
 * answers AWS's SDKs and CLI as Amazon SES v2 does, in its REST API and JSON,
 * with only the endpoint changed (AWS_ENDPOINT_URL_SESV2): signed with
 * Signature Version 4 for the service ses, the path escaped twice, by one of
 * FF's access keys that reaches the whole account, its own or a function's,
 * a read-only one only reading. Its account must be active. Each answer
 * carries its request ID, x-amzn-RequestId; each error its name in
 * x-amzn-ErrorType. GET /verify, unsigned, is the link FF e-mails an address
 * to prove it.
 */
@Injectable()
export class SesFrontDoor extends AwsFrontDoor {
  protected readonly requestName = 'An SES request';

  constructor(
    private readonly directory: StorageDirectory,
    private readonly operations: SesOperations,
    private readonly identities: EmailIdentitiesService,
    private readonly keyUses: KeyUses,
  ) {
    super();
  }

  protected async answer(request: IncomingMessage): Promise<DoorAnswer> {
    const { rawPath, rawQuery } = requestTarget(request.url);
    if (request.method === 'GET' && rawPath === '/verify') return this.verify(new URLSearchParams(rawQuery));
    return json(200, await this.run(request, rawPath, rawQuery));
  }

  protected refusal(error: unknown): DoorAnswer | null {
    return error instanceof SesError ? refused(error) : null;
  }

  protected failure(): DoorAnswer {
    return refused(internalFailure());
  }

  /** The operation's answer, once the request is signed by a key that reaches its account's mail. */
  private async run(request: IncomingMessage, rawPath: string, rawQuery: string): Promise<unknown> {
    const body = await readBody(request, MAX_BODY_BYTES, BODY_REFUSALS);
    const key = await signedKey(this.directory, request, body, SES);
    if (!reachesMail(key)) throw accessDenied(`The access key ${key.id} names buckets, queues or functions, and reaches those alone: not the account's mail.`);
    await activeAccount(this.directory, key.accountId, (state) => accessDenied(`The account is ${state}: its mail answers no key.`));
    let input: Record<string, unknown> = {};
    if (body.length > 0) {
      try {
        input = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
      } catch {
        throw badRequest('The request body is not JSON.');
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('The request body must be a JSON object.');
    }
    // The path's segments are matched as sent, each name then decoded, so that an escaped "/" in a name stays in its segment.
    return this.operations.run(
      { method: request.method ?? 'GET', path: rawPath, query: new URLSearchParams(rawQuery), input },
      {
        accountId: key.accountId,
        keyId: key.id,
        readOnly: key.readOnly,
        actor: keyActor(key),
        ip: request.socket.remoteAddress,
        used: (operation, identity) => this.keyUses.note({ key, service: AwsEndpoint.SESV2, resource: identity, operation }),
      },
    );
  }

  /** The link FF e-mails an address: followed, it proves the address; a page says so, or that the link is no longer good. */
  private async verify(query: URLSearchParams): Promise<DoorAnswer> {
    const proved = await this.identities.verifyAddress(query.get('token') ?? '');
    const html = proved
      ? page(
          'Adresse confirmée',
          `L'adresse ${escapeHtml(proved.identity)} est confirmée : le compte FF ${proved.accountId} peut envoyer des e-mails depuis elle, et vers elle.`,
          `The address ${escapeHtml(proved.identity)} is confirmed: the FF account ${proved.accountId} may send e-mail from it, and to it.`,
        )
      : page(
          'Lien expiré',
          "Ce lien ne sert plus : l'adresse est peut-être déjà confirmée. Un nouveau lien se demande depuis la console, ou avec ff email identities verify.",
          'This link is no longer good: the address may be confirmed already. A new link is asked for from the console, or with ff email identities verify.',
        );
    return { status: proved ? 200 : 404, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }, body: html };
  }
}
