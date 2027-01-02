# Sujets (topics)

Un sujet prévient plusieurs lecteurs d'une même chose, **comme Amazon SNS** : un message y est publié une fois, et chaque file, chaque fonction et chaque adresse web abonnée en reçoit une copie. Quand une commande est passée, le sujet `commandes-passees` peut faire envoyer un reçu, compter le stock et prévenir le serveur d'un partenaire ; le code qui passe la commande n'en connaît aucun. Les SDK et la CLI d'AWS s'en servent tels quels, seule l'adresse du service changeant ([ADR 0021](../adr/0021-fifo-queues-and-topics.md), en anglais).

## Ce que c'est

| | FF | AWS |
|---|---|---|
| API | Celle de SNS, signée avec AWS Signature Version 4, l'adresse de FF dans `AWS_ENDPOINT_URL_SNS` | La même |
| Abonnés | Les files et les fonctions du compte, et des adresses `https://` | Les mêmes, et l'e-mail, les SMS et les notifications mobiles |
| Ce que reçoit un abonné | Le JSON de SNS, signé, ou le message seul (`RawMessageDelivery`) | Le même |
| Filtres | Les politiques de filtre de SNS, sur les attributs du message ou sur son corps | Les mêmes |
| Ordre | Dans un sujet FIFO, l'ordre des messages de chaque groupe, dans chaque file FIFO abonnée | Le même |
| Un message qui n'a pas pu être remis | Dans la file de lettres mortes de l'abonnement ; perdu s'il n'en a pas | Le même |
| Politique d'accès (`Policy`) | Conservée pour un départ vers AWS, sans effet : une clé dit ce qu'elle atteint | Appliquée |
| Limites | Celles de l'offre : le nombre de sujets, d'abonnements par sujet et de requêtes par seconde ; 256 Ko par message, ou jusqu'à 1 Mo si le sujet le dit | Plus hautes |
| Facturation | Par million de requêtes, en dinars, chaque tranche de 64 Ko publiée comptant pour une. Un message envoyé à une adresse web compte pour une requête de plus ; remis à une file ou à une fonction, il compte comme une requête de cette file ou un appel de cette fonction | Par million de requêtes, et par remise |

## Un sujet et ses lecteurs

```bash
ff topics create commandes-passees
ff topics subscribe commandes-passees --queue factures --raw
ff topics subscribe commandes-passees --function envoyer-recu
ff topics publish commandes-passees '{"commande": 42}' --attribute type=nouvelle
ff topics subscriptions commandes-passees
```

Quand `publish` a répondu, chaque file a son message, et chaque appel est gardé jusqu'à ce qu'il soit fait, même si un serveur de FF s'arrête entre-temps. Depuis une fonction, rien à régler : `new SNSClient({})` en Node.js et `boto3.client("sns")` en Python marchent tels quels. Depuis votre machine, `ff keys create --topic commandes-passees` crée une clé qui n'atteint que ce sujet.

**Pour un vrai travail, mettez une file entre le sujet et la fonction.** La fonction lit alors ses messages par lots, chacun est gardé jusqu'à ce qu'il soit traité, et une file de lettres mortes garde ceux qui échouent. `ff init boutique --template fan-out` écrit une application faite ainsi.

## Une adresse web

```bash
ff topics subscribe commandes-passees --https https://boutique.example.com/hooks/commandes
```

FF lui demande d'abord son accord : une requête du type `SubscriptionConfirmation`, dont il faut suivre le lien `SubscribeURL` dans les deux jours. Elle ne reçoit aucun message avant. Ensuite, chaque message est un `POST`. Répondez 2xx une fois le message reçu. Après une réponse 5xx ou 429, ou sans réponse, FF réessaie trois fois, à 20 secondes d'intervalle, ou comme le dit une `DeliveryPolicy` ; après toute autre réponse, il n'insiste pas.

N'importe qui peut écrire à une adresse publique : vérifiez donc la signature du message. La bibliothèque d'AWS le fait, une fois qu'elle connaît l'adresse de FF :

```js
import { MessageValidator } from '@aws-sdk/lib-sns';
const validator = new MessageValidator({ hostPattern: /^sns\.dev\.ffunc\.cloud$/ });
const message = await validator.validate(JSON.parse(body));
```

## Certains messages seulement

```bash
ff topics subscribe commandes-passees --queue livraisons --filter '{"type": ["nouvelle"]}'
```

Le filtre lit les attributs du message, ou les clés de son corps avec `--filter-scope body`. Chaque clé doit convenir, par l'une des valeurs de sa liste. Un message qu'un filtre écarte ne coûte rien de plus.

## Quand l'ordre compte

```bash
ff topics create journal --fifo                    # journal.fifo
ff topics subscribe journal.fifo --queue comptes.fifo --raw
ff topics publish journal.fifo '{"compte": 7, "montant": 20}' --group compte-7 --deduplication-id ecriture-1
```

Chaque file FIFO abonnée reçoit les messages d'un groupe dans l'ordre où ils ont été publiés. Un message publié à nouveau sous le même identifiant de déduplication dans les cinq minutes n'est remis à personne. Un sujet FIFO n'a que des files pour abonnés, et ses messages ne sont pas signés, comme chez AWS.

## Sa vie

- **Métriques et alarmes :** comme CloudWatch pour SNS (`ff topics metrics commandes-passees`). Une alarme sur `NumberOfNotificationsFailed` vous dit qu'un message n'a pas pu être remis.
- **Depuis un compartiment ou un appel :** les notifications d'un compartiment et les destinations d'un appel sans attente peuvent aller à un sujet standard.
- **Sans crédit :** la publication attend du crédit.
- **Supprimer un sujet :** `ff topics delete commandes-passees`, après confirmation, avec ses abonnements ; ce que ses files ont déjà y reste.

## Partir vers AWS

La page [`cli/templates/export/data/sns.md`](../../cli/templates/export/data/sns.md) (en anglais), que `ff export` met dans son kit de sortie ([Partir vers AWS](partir-vers-aws.md)), dit comment chaque sujet et chaque abonnement devient sa ressource AWS. Deux choses y changent : une file d'AWS refuse les messages d'un sujet tant qu'une politique ne les autorise pas, ce que l'export écrit pour vous, et chaque adresse web doit confirmer à nouveau.
