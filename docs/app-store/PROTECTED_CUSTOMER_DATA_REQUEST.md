# Antrag: geschützte Kundendaten (Entwurf)

Vorbereitung für **Phase 4** des [Nachrichtencenters](../plans/PLAN_MESSAGE_CENTER.md) (Kunde und Bestellungen neben dem
Gespräch, Bestellstatus im Chat). **Nicht eingereicht.**

## Wann

- **Phase 1 bis 3 brauchen diesen Antrag nicht.** Mails kommen aus dem Postfach des Händlers, nicht aus der Shopify-API,
  und die App verlangt bis dahin keine Kunden- oder Bestellberechtigung.
- Einreichen, **wenn Phase 4 im Dev-Shop läuft**, vor dem Deploy der neuen Berechtigungen. Shopify gewährt den Zugang
  nach Zweck und will den Zweck sehen. Zu früh gestellt gibt es nichts zu zeigen.
- **Nicht während einer laufenden App-Prüfung:** Dann nimmt Shopify laut Entwicklerforum keinen Antrag an.
- Für Tests im Development-Shop braucht es keine Prüfung.
- Wie lange die Prüfung dauert, steht in keiner gefundenen Quelle. Puffer einplanen.

## Wo

Partner Dashboard → Apps → ContentPilot AI → API access requests → *Protected customer data access* → Request access.
Reihenfolge: zuerst *Protected customer data*, dann **jedes Feld einzeln** mit Grund, zuletzt *Data protection details*.

## Was wir beantragen

| Feld | Beantragen? | Grund |
|---|---|---|
| Protected customer data (Stufe 1) | ja | Bestellungen und Kundensprache |
| Name | ja | Anrede in der Antwort, Anzeige neben dem Gespräch |
| Email | ja | Absender einer Mail dem Kunden zuordnen, Abgleich im Chat |
| Address | **nein** | Für Status und Sendungslink nicht nötig |
| Phone | **nein** | Erst mit WhatsApp |

Weniger beantragen beschleunigt die Prüfung und lässt sich später ergänzen.

## Texte (englisch, so ins Formular)

**Protected customer data**

> ContentPilot includes a customer support inbox for merchants who sell in several languages. When a customer writes to
> the store, the merchant sees the message translated into their own language, together with the orders the customer is
> asking about, and answers in the customer's language. We read order number, order date, fulfillment status and tracking
> link to answer "where is my order" questions, and the customer's language to choose the language of the reply. The data
> is shown only to the merchant's own staff and to the customer it belongs to. We do not use it for advertising,
> profiling or resale.

**Name**

> Shown next to the conversation so that the merchant recognizes who is writing, and used for the salutation in the reply
> that the merchant reviews before sending.

**Email**

> Used for one purpose: matching the sender address of an incoming message to the store's customer, so that the right
> orders are shown. In the storefront chat, order information is only given after the visitor has entered an order number
> and the matching email address. It is never used for marketing without the customer's marketing consent.

## Data protection details: was vorher wahr sein muss

Shopify fragt die Punkte einzeln ab. **Nur ankreuzen, was beim Einreichen gebaut und nachweisbar ist.**

Stufe 1:

- [ ] Nur die Felder oben werden gelesen, und nur für diesen Zweck
- [ ] Datenschutzseite nennt Daten, Zweck, KI-Anbieter und Speicherort
- [ ] Vereinbarung zur Auftragsverarbeitung mit Händlern ist veröffentlicht (rechtlich geprüft)
- [ ] Marketing nur mit Zustimmung, Widerspruch wird beachtet
- [ ] Keine automatische Entscheidung mit rechtlicher Wirkung
- [ ] Aufbewahrungsfristen laufen automatisch ([DATA_RETENTION_AND_CLEANUP.md](../architecture/DATA_RETENTION_AND_CLEANUP.md))
- [ ] Verschlüsselung bei Übertragung und Speicherung

Stufe 2 (weil Name und E-Mail dabei sind):

- [ ] Backups verschlüsselt
- [ ] Test- und Produktionsdaten getrennt
- [ ] Schutz gegen Datenabfluss beschrieben (wer kann exportieren, was wird begrenzt)
- [ ] Zugriff der Mitarbeitenden begrenzt, starke Passwörter und Zwei-Faktor-Anmeldung bei Railway, GitHub, Shopify, Cloudflare
- [ ] Zugriffsprotokoll auf Kundendaten
- [ ] Plan für Vorfälle mit Rollen, Meldewegen und der 24-Stunden-Frist an Shopify

## Offene Frage: Rücksynchronisation

Shopifys API-Bedingungen verlangen laut unserer
[Zusammenfassung](SHOPIFY_APPROVAL_REQUIREMENTS.md), dass öffentliche Apps erhobene Kundendaten in den Shop
zurückschreiben oder das anbieten. Betroffen wäre der **Chatbot**, sobald ein Besucher dort seine E-Mail-Adresse hinterlässt
(Phase 3). Vor Phase 3 im Originaltext nachlesen. Mögliche Lösung: ein Knopf «Als Kunde in Shopify anlegen», der
`write_customers` braucht und damit erst in Phase 4 möglich ist.

## Quellen

- [Work with protected customer data](https://shopify.dev/docs/apps/launch/protected-customer-data) (Suchauszug)
- [SHOPIFY_APPROVAL_REQUIREMENTS.md](SHOPIFY_APPROVAL_REQUIREMENTS.md) §4 und §6.2
