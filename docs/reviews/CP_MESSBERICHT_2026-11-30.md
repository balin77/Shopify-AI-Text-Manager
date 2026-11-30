# ContentPilot – Messbericht vom 30.11.2026

## 1. Rahmen

| | |
|---|---|
| Shop | Live-Shop des Owners (kein Dev-Shop; `partnerDevelopment: false`) |
| Zugang | Admin-Token der Custom-App "Backend Connector" (kein Token in diesem Bericht) |
| API-Version | Admin GraphQL **2026-07** für alle Messungen. Die Webhook-Subscription wurde von Shopify mit **2026-10** angelegt (App-Einstellung). |
| Schema-Versionen (Teil A) | 2026-07, 2026-10 (nächste stabile), 2027-01 (Release Candidate), unstable |
| Zeitraum | 30.11.2026, 08:27–09:05 MEZ |
| Sprachen | de (primär), en, es, fr, it – alle veröffentlicht |
| Themes | 1 MAIN, 2 UNPUBLISHED |
| Schreiben | nur auf eigene Testobjekte `cp-probe-*`. Produkt als **Entwurf** (`status: DRAFT`, `publishedAt: null`, 0 Veröffentlichungen), nie veröffentlicht. Alles abgeräumt (Abschnitt 4). |

Rohdaten liegen lokal beim Owner unter `D:\Dev\cp-messung\log\`, die Skripte unter `D:\Dev\cp-messung\tools\` (Zugang und Wiederholung: [ADMIN_API_MESSZUGANG.md](../operations/ADMIN_API_MESSZUGANG.md)).

## 2. Übersicht

| Punkt | Frage | gemessen | Ergebnis in einem Satz | Beleg |
|---|---|---|---|---|
| A1 | Webhook-Themen | ja | `TRANSLATABLE_CONTENT_CREATE`/`_UPDATE` gibt es **nur in `unstable`**; es gibt in keiner Version ein Thema mit FILE/FILES/MEDIA; `METAOBJECTS_UPDATE` gibt es überall. | Anhang A |
| A2 | `TranslatableResourceType` | ja | Alle zehn gefragten Typen sind in allen vier Versionen vorhanden, dazu `ARTICLE_IMAGE` und `COLLECTION_IMAGE`. | Anhang A |
| A3 | Weitere Felder | ja | Alle vier Felder existieren; `ShopLocaleInput` = `published`, `marketWebPresenceIds`; `translationsRemove(resourceId, translationKeys, locales, marketIds)`, `userErrors { code field message }`. | Anhang A |
| A4 | Repo-Tests | ja | 14/15 grün; der eine Fehlschlag kommt von einem **nicht lesbaren Schema** (lokale `.env` pinnt die abgekündigte Version 2025-10 → HTTP 400), **nicht** von einem neuen Thema; mit 2026-07 laufen alle Tests grün. | Anhang B |
| B1 | Verzögerung des Bildtexts | ja | Wert und neuer `digest` von `alt` sind bei **beiden** Schreibwegen schon bei der ersten Abfrage nach 0,3–0,4 s sichtbar (je 3 Läufe; Min 0,3 / Max 0,4 / Median 0,3 s). | Anhang C |
| B2 | Löst ein Bildtext-Write `products/update` aus? | ja | **Ja**: `fileUpdate` 3/3, `productUpdateMedia` 3/3, `metafieldsSet` 2/2, jeweils nach 2,7–4,0 s; Übersetzungs-Writes lösten keinen eigenen Webhook aus. | Anhang D |
| B3 | Erreicht `MEDIA_IMAGE` die ganze Bibliothek? | ja | **Ja**: alle 3854 Bilddateien, auch die 535 ohne Produkt; die Seite mit 250 kostet **24 Punkte** (nicht 752); `translatableResourcesByIds` mit 250 IDs kostet 24. | Anhang E |
| B4 | Form der Wertflächen | ja | Alle neun Typen antworten wie erwartet, und jeder Eintrag hat einen `digest`; `SHOP` hat nur `meta_title` und `meta_description`; kein Theme-Schlüssel kommt in mehr als einer Ressource vor. | Anhang F |
| B5 | `digest` bei Unterressourcen | ja | Option, Optionswert und einzeiliges Text-Metafeld haben einen `digest`, beim Testprodukt und bei einem echten Produkt. | Anhang G |
| B6 | `translationsRemove` ohne Übersetzung | ja | Kein Fehler, aber `translations: null` (nicht `[]`); ein unbekannter Schlüssel und sogar die Sprache `xx` werden **stillschweigend angenommen**: keine `userErrors`, weder per `field` noch per Index. | Anhang H |
| B7 | Storefront und JSON-Metafeld | teilweise | Ein JSON-Metafeld ist übersetzbar (`type: JSON`, mit `digest`), und `translationsRegister` mit `{"t":"fr"}` wird bestätigt; der Storefront-Teil ist **nicht gemessen**, weil es kein Storefront-Token gibt und das Testprodukt unveröffentlicht ist. | Anhang I |
| B8 | `products/<handle>.js` in Fremdsprache | ja | `media[].alt` kommt **übersetzt** zurück (en/fr/it/es geprüft); ein Element `cp-vg-alt-debug` gibt es nicht. | Anhang J |

## 3. Abgleich mit den Annahmen im Code

| Annahme im Code | Messung | Urteil |
|---|---|---|
| `fileUpdate` löst `products/update` aus (bisher „NICHT gemessen“, M-a) | 3/3 Webhooks nach 2,7 / 4,0 / 2,9 s. `productUpdateMedia` 3/3 nach 2,9 / 2,9 / 3,0 s. | **bestätigt** |
| Bildtexte erscheinen schnell in `translatableResource` (M-b) | Wert und `digest` sind schon bei der ersten Abfrage da (0,3–0,4 s nach dem Senden); die Messauflösung reicht nicht tiefer. | **bestätigt**; die Verzögerung liegt unter der Messauflösung |
| `MEDIA_IMAGE` umfasst die ganze Bibliothek | 3854 von 3854 Bilddateien, auch 535 Bibliotheksbilder ohne Produkt | **bestätigt** |
| `mediaSweepPageCost`: 250 pro Seite = 752 Punkte | Gemessen `requestedQueryCost` 24 und `actualQueryCost` 24 pro Seite | **widerlegt**: die Annahme ist rund 30-mal zu hoch und bremst den Durchlauf unnötig |
| Unterressourcen haben einen `digest` | Option, Optionswert und Metafeld haben einen `digest` | **bestätigt** |
| Jeder Theme-Schlüssel gehört zu genau einer Gruppe | 4889 Schlüssel, davon 0 in mehr als einer Ressource; die Schlüssel tragen ein Hash-Suffix (`…heading:3dlvnwxiqp2n1`) | **bestätigt** auf diesem Shop. Es werden nur Ressourcen des MAIN-Themes geliefert (`?theme_id=…`), die zwei unveröffentlichten Themes fehlen |
| Ein Entfernen ohne vorhandene Übersetzung gibt keinen Fehler | `userErrors: []`, aber `translations: null` | **bestätigt**. Der Code muss `null` wie `[]` behandeln |
| `removeAcrossLocalesResilient`: ein Fehler, der Schlüssel nennt, führt zu einem zweiten Aufruf | Shopify lehnt unbekannte Schlüssel und eine ungültige Sprache **nicht** ab; es gibt keine `userErrors` | **diese Verzweigung tritt nie ein**: der zweite Aufruf ist toter Code, und Tippfehler in Schlüsseln bleiben unbemerkt |
| Es gibt noch keinen stabilen `translatable_content`-Webhook | Nur in `unstable`, nicht in 2026-07, 2026-10 oder 2027-01 (RC) | **bestätigt** |

### Weitere Befunde, die Annahmen im Code berühren

1. **Ein leerer Alt-Text ist NICHT abwesend.** Ein Bild ohne Alt-Text liefert `translatableContent: [{ key: "alt", value: "", digest: "e3b0c442…b855" }]`, also den SHA-256 des leeren Strings (3 Proben, dazu 3854 von 3856 Knoten mit Schlüssel `alt`, obwohl nur 3318 einen Alt-Text haben). Auch `product_type: ""` wird gelistet. Das **widerspricht** der Begründung in CLAUDE.md (Paket 3 / 7.1): Dort heisst es, ein ausserhalb geleerter Alt-Text habe keinen `translatableContent`-Eintrag und sei von einem ungelesenen Knoten nicht zu unterscheiden. Für Alt-Texte ist ein Leeren unterscheidbar (Wert `""`, `digest` = SHA-256 von `""`). Auch die Regel „eine leere Liste beweist nichts“ gilt hier anders: Die Liste war nie leer, nur der Wert.
2. **Der `digest` ist der SHA-256 des UTF-8-Werts** (6 von 6 Proben: Option, Optionswert, Metafeld, je Test- und Echtprodukt, dazu der leere Alt). Ein erwarteter `digest` lässt sich also lokal berechnen.
3. **Eine reine Metafeld-Änderung löst `products/update` aus** (2/2, nach 3,3 und 3,7 s; dazu ein dritter Fall beim Anlegen des JSON-Metafelds in B7). Der Code führt das als „not known to“.
4. **`translationsRegister` und `translationsRemove` lösen offenbar kein `products/update` aus.** 7 Aufrufe zwischen 09:02:21 und 09:02:30 ergaben genau einen Webhook, und dessen `updated_at` (09:02:31) passt zum Metafeld-Write. Das ist ein schwacher Beleg: nur ein Zeitfenster.
5. **`translatableResources(MEDIA_IMAGE)` enthält Fremdkörper.** 2 der 3856 IDs sind keine Bilddateien: Eine `MediaImage`-GID löst über `node` als `ExternalVideo` auf (mit leerem `translatableContent`), eine weitere liefert `node: null` und `translatableResource: null`.
6. **Auf dem Testprodukt wurde automatisch übersetzt.** Um 09:00:36 bekam `title` Übersetzungen in en, es, fr und it, 12 s nach dem zweiten Titel-Write (09:00:24). Alt-Texte, Option und Metafeld blieben trotz 6 Alt-Writes und 2 Metafeld-Writes unübersetzt. Welche App das war, lässt sich von hier nicht belegen. Das Muster passt zu ContentPilot mit eingeschalteter Auto-Übersetzung: Der erste Write setzt die Baseline, der zweite gilt als bewiesene Bewegung. Prüfenswert ist, warum die Alt-Änderungen am selben Produkt **keine** Übersetzung auslösten.
7. **Ein zweiter, ungeklärter Webhook:** Nach `fileUpdate` B1 kam 49,8 s später ein weiterer `products/update` mit unverändertem Inhalt (`updated_at` 08:52:30). Von mir stammte in diesem Moment kein Write. Möglich ist der Write einer anderen App auf das Produkt.
8. **`productDelete` nimmt die Produktmedien aus der Dateibibliothek mit** (`node(MediaImage)` war danach `null`; ein `fileDelete` war nicht nötig).
9. **`SHOP` hat keinen Schlüssel für den Shop-Namen**, nur `meta_title` (SINGLE_LINE) und `meta_description` (MULTI_LINE); die Ablehnungsregel für den Shop-Namen greift hier also nie.
10. **`productUpdateMedia` und `productCreateMedia` sind in 2026-07 als deprecated markiert**, funktionieren aber.
11. Die Kosten der Wertflächen-Seite (`first: 10`) betragen requested 14 bei 1 Sprach-Alias und 26 bei 4; `actualQueryCost` richtet sich nach der Anzahl Knoten, nicht nach der Anzahl `translatableContent`-Einträge (`LOCALE_CONTENT` mit 4711 Einträgen kostet actual 4 bzw. 6).

## 4. Abräum-Protokoll

| Objekt | ID | Abgeräumt durch | Prüfung durch erneutes Lesen |
|---|---|---|---|
| Webhook-Subscription `cp-probe-products-update` (PRODUCTS_UPDATE → Quick-Tunnel) | `WebhookSubscription/2623881347404` | `webhookSubscriptionDelete` (gibt `deletedWebhookSubscriptionId` zurück) | `node` = null; `webhookSubscriptions` dieser App: 0 |
| Testprodukt `cp-probe-produkt` (DRAFT) | `Product/16379569537356` | `productDelete(synchronous: true)` | `node` = null; `products(query:"handle:cp-probe*")` = [] |
| Testbild `cp-probe-alt.png` | `MediaImage/78439643316556` | mit dem Produkt gelöscht | `node` = null; `files(query:"filename:cp-probe*")` = [] |
| Option `cp-probe-farbe` / Wert `cp-probe-rot` | `ProductOption/19060018970956`, `ProductOptionValue/14193003102540` | mit dem Produkt | beide `node` = null |
| Metafelder `cp_probe.text`, `cp_probe.alt_probe` | `Metafield/207378447663436`, `Metafield/207378705514828` | mit dem Produkt | beide `node` = null |
| Übersetzungen auf dem Testprodukt (Titel en/es/fr/it von Dritten, `cp-probe titolo` es, JSON-Metafeld fr) | – | B6-Entfernen bzw. mit dem Produkt | `translatableResource(Product)` = null |
| Quick-Tunnel (cloudflared) und lokaler Empfänger | – | Prozesse beendet | kein `cloudflared.exe` mehr aktiv |

Kein bestehendes Objekt des Shops wurde verändert. Gelesen wurden: Produkte, Dateien, Themes (nur IDs und Rollen), Wertflächen und ein echtes Produkt für B5. Auf der Storefront wurde nur öffentlich gelesen (B8).

Nebenwirkungen ausserhalb des Shops:
- Im Repo ContentPilot wurde der Branch `claude/auto-translation-gaps` per Fast-Forward auf `origin` gebracht (Arbeitsbaum war sauber; `a9ca0207` → `2fd3614e`).
- Der Vermerk, wo das Mess-Token liegt (ohne Token), steht in `docs/operations/ADMIN_API_MESSZUGANG.md`.
- `cloudflared.exe` liegt noch unter `D:\Dev\cp-messung\bin\` (offizielles Release, Signatur „Cloudflare, Inc.“ gültig) und bleibt für künftige Messungen liegen.

---

## 5. Anhang

### A – Schema-Introspection (A1–A3)

Abgefragt am öffentlichen Proxy `https://shopify.dev/admin-graphql-direct-proxy/<version>`. Eine erfundene Version (`2099-01`, `2027-04`) antwortet mit `{"error":"Invalid API version"}`, damit ist sichergestellt, dass der Proxy wirklich nach Versionen unterscheidet. 2027-01 ist laut Shopify-Doku derzeit Release Candidate. Rohdaten: `log/schema-<version>.json`, `log/partA.json`.

```graphql
{ __type(name:"WebhookSubscriptionTopic"){ enumValues(includeDeprecated:true){ name isDeprecated } } }
{ __type(name:"TranslatableResourceType"){ enumValues(includeDeprecated:true){ name } } }
{ __type(name:"Mutation"){ fields { name args { name type {…} } } } }   # translationsRemove
{ __type(name:"FileUpdateInput"){ inputFields { name type {…} } } }       # dito MetafieldsSetInput, ShopLocaleInput
```

| Abfrage | 2026-07 | 2026-10 | 2027-01 | unstable |
|---|---|---|---|---|
| Themen gesamt | 223 | 234 | 234 | 279 |
| `TRANSLATABLE_CONTENT_CREATE` | – | – | – | ja |
| `TRANSLATABLE_CONTENT_UPDATE` | – | – | – | ja |
| weitere mit `TRANSLAT` | `MACHINE_TRANSLATION_BATCH_COMPLETED` | dito | dito | dito |
| mit FILE / FILES / MEDIA | keine (der Treffer `PROFILES_*` enthält nur die Buchstabenfolge) | keine | keine | keine |
| `METAOBJECTS_CREATE/UPDATE/DELETE` | ja | ja | ja | ja |
| `MEDIA_IMAGE`, `METAOBJECT`, `LINK`, `FILTER`, `SHOP` | ja | ja | ja | ja |
| `ONLINE_STORE_THEME_JSON_TEMPLATE`, `_SECTION_GROUP`, `_SETTINGS_CATEGORY`, `_SETTINGS_DATA_SECTIONS`, `_LOCALE_CONTENT` | ja | ja | ja | ja |
| Bild-Typen | `ARTICLE_IMAGE`, `COLLECTION_IMAGE`, `MEDIA_IMAGE` | dito | dito | dito |
| `Product.variantsCount` | `Count` | dito | dito | dito |
| `Market.currencySettings` → `MarketCurrencySettings { baseCurrency: CurrencySetting!, localCurrencies, roundingEnabled }` | ja | ja | ja | ja |
| `FileUpdateInput.referencesToAdd` | `[ID!]` | dito | dito | dito |
| `MetafieldsSetInput.compareDigest` | `String` | dito | dito | dito |
| `ShopLocaleInput` | `published: Boolean`, `marketWebPresenceIds: [ID!]` | dito | dito | dito |
| `translationsRemove`-Argumente | `resourceId: ID!`, `translationKeys: [String!]!`, `locales: [String!]!`, `marketIds: [ID!]` | dito | dito | dito |
| Payload | `translations: [Translation!]`, `userErrors: [TranslationUserError!]!` | dito | dito | dito |
| `TranslationUserError` | `code: TranslationErrorCode`, `field: [String!]`, `message: String!` | dito | dito | dito |
| `TranslationErrorCode` | 18 Werte (BLANK … INVALID_VALUE_FOR_HANDLE_TRANSLATION) | 18 | 19 (+`INTERNAL_ERROR`) | 19 |

### B – Repo-Tests (A4)

Lokaler Branch lag hinter `origin`, zwei der drei Dateien fehlten. Nach dem Fast-Forward auf `2fd3614e`:

```
SHOPIFY_SCHEMA_CHECK=1 npx vitest run tests/unit/translatable-content-webhook.live.test.ts tests/unit/value-surface-sweep-schema.live.test.ts tests/unit/collection-sources-schema.live.test.ts
```

Wörtlich (Farbcodes entfernt; vollständig in `log/a4-vitest.txt`):

```
 ✓ tests/unit/collection-sources-schema.live.test.ts (3 tests) 948ms
 ❯ tests/unit/translatable-content-webhook.live.test.ts (2 tests | 1 failed) 1352ms
     × could reach the schema of every pinned version (an unreachable schema is NOT a negative answer) 9ms
     ✓ no translatable-content, file or media webhook topic exists in a pinned version yet 0ms
 ✓ tests/unit/value-surface-sweep-schema.live.test.ts (10 tests) 6008ms
     ✓ the composed document validates for every type, with several locales  5087ms

 FAIL  tests/unit/translatable-content-webhook.live.test.ts > webhook topics that would replace the drift sweep (live schema) > could reach the schema of every pinned version (an unreachable schema is NOT a negative answer)
AssertionError: The schema proxy could not be read — do NOT take that as 'the topic does not exist'. Re-run where shopify.dev is reachable.: expected [ '2025-10: HTTP 400' ] to deeply equal []

- Expected
+ Received

- []
+ [
+   "2025-10: HTTP 400",
+ ]

 ❯ tests/unit/translatable-content-webhook.live.test.ts:97:7

 Test Files  1 failed | 2 passed (3)
      Tests  1 failed | 14 passed (15)
```

Diagnose: **Das Schema war nicht lesbar.** Die Version kommt aus `resolveApiVersionString()`, also aus `SHOPIFY_API_VERSION=2025-10` in der lokalen `.env`. Der Proxy antwortet darauf mit `{"error":"Invalid API version"}`, denn 2025-10 ist laut Shopify seit dem 1.10.2026 nicht mehr unterstützt. Gegenprobe mit `SHOPIFY_API_VERSION=2026-07`: `translatable-content-webhook.live.test.ts (2 tests)`, beide grün (`log/a4-vitest-2026-07.txt`). Zu empfehlen ist, die lokale `.env` auf 2026-07 zu setzen.

### C – B1: Verzögerung des Bildtexts

Ablauf pro Lauf:
1. `translatableResource` lesen, um den alten `digest` festzuhalten.
2. Write senden.
3. Ab der Write-Antwort alle 2 s `translatableResource(resourceId: MediaImage) { translatableContent { key value digest } }` lesen, höchstens 120 s.

Gemessen wird die Zeit ab dem Senden. Ein Lauf dauert insgesamt mindestens 65 s, damit sich die Webhook-Zeitfenster nicht überlappen. Das Medium war nach dem Anlegen bei der 2. Abfrage `READY`. Rohdaten: `log/b1b2.jsonl`, `log/b1b2-console.txt`.

```graphql
mutation($f:[FileUpdateInput!]!){ fileUpdate(files:$f){ files{ id alt fileStatus updatedAt } userErrors{ field message code } } }
mutation($p:ID!,$m:[UpdateMediaInput!]!){ productUpdateMedia(productId:$p, media:$m){ media{ id alt status } mediaUserErrors{ field message code } } }
query($id:ID!){ translatableResource(resourceId:$id){ resourceId translatableContent{ key value digest } } }
```

| Lauf | Schreibzeit (MEZ) | Wert | erste Abfrage | Wert da | neuer `digest` da | Kosten Write / Read |
|---|---|---|---|---|---|---|
| fileUpdate 1 | 08:51:42.784 | cp-probe Alt B1 | 0,3 s | 0,3 s | 0,3 s (`1c03efd7559b…`) | 10 / 2 |
| fileUpdate 2 | 08:52:48 | cp-probe Alt B2 | 0,4 s | 0,4 s | 0,4 s (`8841f3ae15eb…`) | 10 / 2 |
| fileUpdate 3 | 08:53:54 | cp-probe Alt B3 | 0,3 s | 0,3 s | 0,3 s (`2d746dc88892…`) | 10 / 2 |
| productUpdateMedia 1 | 08:54:59 | cp-probe Alt C1 | 0,3 s | 0,3 s | 0,3 s (`5c8ac97ff6ea…`) | 10 / 2 |
| productUpdateMedia 2 | 08:56:04 | cp-probe Alt C2 | 0,3 s | 0,3 s | 0,3 s (`232a94fb6b0f…`) | 10 / 2 |
| productUpdateMedia 3 | 08:57:10 | cp-probe Alt C3 | 0,4 s | 0,4 s | 0,4 s (`8ae2394c65ca…`) | 10 / 2 |

| Weg | Min | Max | Median |
|---|---|---|---|
| fileUpdate (Wert / `digest`) | 0,3 s | 0,4 s | 0,3 s |
| productUpdateMedia (Wert / `digest`) | 0,3 s | 0,4 s | 0,3 s |

Lesehinweis: Die gemessene Zeit ist die der **ersten** Abfrage; der Wert war jedes Mal schon da. Die tatsächliche Verzögerung ist also höchstens so gross wie diese Zeit und kann kürzer sein. Kosten bei jeder Abfrage: `requestedQueryCost` 2, `actualQueryCost` 2, `throttleStatus` maximal 2000, verfügbar zwischen 1976 und 1990, `restoreRate` 100.

Auszug aus der Antwort (fileUpdate 1):

```json
{"fileUpdate": {"files": [{"id": "gid://shopify/MediaImage/78439643316556", "alt": "cp-probe Alt B1", "fileStatus": "READY", "updatedAt": "2026-11-30T07:51:42Z"}], "userErrors": []}}
```

### D – B2: Webhook `products/update`

Aufbau:
- Quick-Tunnel `cloudflared` 2026.11.2 zeigt auf einen lokalen Empfänger.
- Der Empfänger protokolliert `X-Shopify-Topic`, `-Triggered-At`, `-Webhook-Id` und `-Event-Id`, dazu die Produkt-GID und `updated_at`; bei `cp-probe` zusätzlich Titel und Alt-Texte.
- Die HMAC wurde nicht geprüft, weil das App-Secret nicht vorlag. Zur Zuordnung wurden Produkt-GID und Inhalt des Webhooks verwendet.

```graphql
mutation($u:String!){ webhookSubscriptionCreate(topic: PRODUCTS_UPDATE, webhookSubscription:{ uri:$u, format: JSON, name: "cp-probe-products-update" }){ webhookSubscription{ id topic uri name apiVersion { handle } } userErrors{ field message } } }
```

Antwort: `apiVersion: "2026-10"`, `userErrors: []`, Kosten 10/10. Webhooks innert 60 s nach jedem Write (Rohdaten `log/webhooks.jsonl`; es kamen nur Webhooks des Testprodukts, 0 von anderen Produkten):

| Write | Webhook nach | Inhalt (Titel / media.alt) |
|---|---|---|
| Kontrolle `productUpdate` Titel → „cp-probe-produkt kontrolle“ | 2,1 s | kontrolle / Alt A |
| fileUpdate B1 | 2,7 s **und 49,8 s** | Alt B1 / Alt B1 (der zweite ist ungeklärt, siehe Befund 7) |
| fileUpdate B2 | 4,0 s | Alt B2 |
| fileUpdate B3 | 2,9 s | Alt B3 |
| productUpdateMedia C1 | 2,9 s | Alt C1 |
| productUpdateMedia C2 | 2,9 s | Alt C2 |
| productUpdateMedia C3 | 3,0 s | Alt C3 |
| metafieldsSet `cp_probe.text` M1 | 3,3 s | Alt C3 (unverändert) |
| metafieldsSet `cp_probe.text` M2 | 3,7 s | Alt C3 |
| Kontrolle `productUpdate` Titel → „cp-probe-produkt“ | 2,1 s | cp-probe-produkt |
| B6/B7: 5× translationsRemove, 2× translationsRegister, 1× metafieldsSet (JSON) | 1 Webhook um 09:02:33, `updated_at` 09:02:31 = metafieldsSet | – |

Die Subscription wurde danach gelöscht (Abschnitt 4).

### E – B3: `MEDIA_IMAGE`-Durchlauf

```graphql
query($a:String){ translatableResources(resourceType: MEDIA_IMAGE, first:250, after:$a){ nodes{ resourceId translatableContent{ key digest } } pageInfo{ hasNextPage endCursor } } }
query($a:String){ files(first:250, after:$a, query:"media_type:IMAGE"){ nodes{ id fileStatus alt createdAt } pageInfo{ hasNextPage endCursor } } }
query($a:String){ products(first:8, after:$a){ nodes{ id media(first:250){ nodes{ id mediaContentType } } } pageInfo{ hasNextPage endCursor } } }
query($ids:[ID!]!){ translatableResourcesByIds(resourceIds:$ids, first:250){ nodes{ resourceId translations(locale:"en"){ key value outdated } } pageInfo{ hasNextPage } } }
```

| Grösse | Wert |
|---|---|
| Seiten `translatableResources(MEDIA_IMAGE)` | 16 (15 × 250 + 106), vollständig (`hasNextPage: false`) |
| Kosten pro Seite | requested **24**, actual 24 (letzte Seite actual 12) |
| Knoten | 3856, davon 3854 mit Schlüssel `alt`, 0 ohne `digest` |
| Bilddateien (`files`, 16 Seiten, je requested und actual 13) | 3854, davon 3318 mit Alt-Text |
| Produktbilder (Medien aller Produkte, 6 Seiten, requested 58, actual 18–26) | 3319 |
| Dateien ohne Produkt | 535, **alle 535 im Durchlauf**; 4 davon haben einen Alt-Text, alle 4 im Durchlauf |
| Dateien, die im Durchlauf fehlen | 0 |
| IDs im Durchlauf, die keine Datei sind | 2 (`MediaImage/75456368083276` löst als `ExternalVideo` auf; `MediaImage/77076844904780`: `node` null) |
| `translatableResourcesByIds` mit 250 IDs und 1 Sprache | 250 Knoten, `hasNextPage: false`, requested 24, actual 24; in diesem Ausschnitt 0 übersetzte `alt` in en |

Leere Alt-Texte (3 Proben, Datei aus der Bibliothek):

```json
{"translatableResource": {"translatableContent": [{"key": "alt", "value": "", "digest": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}]}}
```

### F – B4: Wertflächen

Abfrage pro Typ (`first: 10`; zweite Variante mit 4 Aliassen en, es, fr, it):

```graphql
query($t:TranslatableResourceType!,$a:String){ translatableResources(resourceType:$t, first:10, after:$a){ nodes{ resourceId translatableContent{ key value digest type locale } en: translations(locale:"en"){ key value outdated } } pageInfo{ hasNextPage endCursor } } }
```

| Typ | Knoten (Seite 1) | weitere Seiten | Beispiel-`resourceId` | Schlüssel | Einträge ohne `digest` | Kosten 1 Alias (req/act) | Kosten 4 Aliasse (req/act) |
|---|---|---|---|---|---|---|---|
| METAOBJECT | 10 | ja | `Metaobject/91636760908` | `label` | 0 | 14/14 | 26/26 |
| LINK | 10 | ja | `Link/598328738124` | `title` | 0 | 14/14 | 26/26 |
| ONLINE_STORE_THEME_JSON_TEMPLATE | 10 (gesamt 12) | ja | `OnlineStoreThemeJsonTemplate/404?theme_id=197347967308` | 123 verschiedene, z. B. `section.404.json.main.heading:3dlvnwxiqp2n1` | 0 | 14/14 | 26/26 |
| ONLINE_STORE_THEME_SECTION_GROUP | 2 | nein | `OnlineStoreThemeSectionGroup/footer-group?theme_id=…` | 10, z. B. `section.sections/footer-group.json.footer.newsletter_heading:3mws8faawdff7` | 0 | 14/5 | 26/8 |
| ONLINE_STORE_THEME_SETTINGS_CATEGORY | 2 | nein | `OnlineStoreThemeSettingsCategory/Logo?theme_id=…&first_setting_id=logo` | `general.brand_headline`, `general.brand_description`, `general.brand_image`, `general.logo`, `general.favicon` | 0 | 14/5 | 26/8 |
| ONLINE_STORE_THEME_SETTINGS_DATA_SECTIONS | 1 | nein | `OnlineStoreThemeSettingsDataSections/197347967308` | keine (leer) | – | 14/4 | 26/6 |
| ONLINE_STORE_THEME_LOCALE_CONTENT | 1 | nein | `OnlineStoreThemeLocaleContent/197347967308` | 4711 (z. B. `shopify.sentence.words_connector`, `shopify.checkout.general.page_title`) | 0 | 14/4 | 26/6 |
| FILTER | 5 | nein | `OnlineStoreFilterSetting/89915588940` | `label` | 0 | 14/9 | 26/15 |
| SHOP | 1 | nein | `Shop/84724678988` | **vollständig:** `meta_title` (SINGLE_LINE_TEXT_FIELD, mit `digest`), `meta_description` (MULTI_LINE_TEXT_FIELD, mit `digest`) | 0 | 14/4 | 26/6 |

Wertetypen beim JSON-Template: SINGLE_LINE_TEXT_FIELD 30, FILE_REFERENCE 20, INLINE_RICH_TEXT 40, URL 5, RICH_TEXT_FIELD 28. Übersetzte en-Werte auf Seite 1: Metaobjekte 10, Links 10, JSON-Template 134 (6 `outdated`), Section-Gruppen 5, Locale-Content 4711, Filter 3, Shop 2 (2 `outdated`).

Theme-Überschneidung: Alle fünf Theme-Typen wurden vollständig durchgeblättert (`first: 250`, je eine Seite, requested 24, actual 2–3). Ergebnis: 4889 verschiedene Schlüssel, **0** davon in mehr als einer `resourceId`, 0 in mehr als einem Typ (`log/b4-theme-dups.json`). Alle `resourceId`s tragen `theme_id=197347967308`, die ID des MAIN-Themes.

### G – B5: Unterressourcen

```graphql
query($id:ID!){ translatableResource(resourceId:$id){ resourceId translatableContent{ key value digest type locale } en: translations(locale:"en"){ key value outdated } } }
```

| Ressource | Schlüssel / Wert | `digest` gesetzt | en-Übersetzung |
|---|---|---|---|
| Test: `ProductOption/19060018970956` | name = „cp-probe-farbe“ | ja (= SHA-256 des Werts) | – |
| Test: `ProductOptionValue/14193003102540` | name = „cp-probe-rot“ | ja | – |
| Test: `Metafield/207378447663436` (single_line_text_field) | value = „cp-probe Metafeldtext“ | ja | – |
| Echt: `ProductOption/11753034514764` | name = „Grösse“ | ja | „Size“ |
| Echt: `ProductOptionValue/2758615007564` | name = „Klein 15cm“ | ja | „Small 15cm“ |
| Echt: `Metafield/193013845262668` (single_line_text_field) | value = „new“ | ja | – |

Typ jeweils `SINGLE_LINE_TEXT_FIELD`. Kosten pro Abfrage: requested und actual 2–3.

### H – B6: `translationsRemove`

Ausgangslage: Das Testprodukt hatte, durch Dritte übersetzt (Befund 6), in allen vier Sprachen einen `title`. Deshalb wurde zuerst die `es`-Übersetzung entfernt und das Fehlen durch erneutes Lesen belegt (09:02:22): `es: []`, en „cp-probe-product“, fr „cp-probe-produit“, it „cp-probe-prodotto“.

```graphql
mutation($id:ID!,$k:[String!]!,$l:[String!]!){ translationsRemove(resourceId:$id, translationKeys:$k, locales:$l){ translations{ key locale value market{ id } } userErrors{ field message code } } }
```

| Aufruf | `translations` | `userErrors` |
|---|---|---|
| Vorbereitung: `["title"]`, `["es"]`, Übersetzung **vorhanden** | `[{key: "title", locale: "es", value: "cp-probe-producto"}]` | `[]` |
| `["title"]`, `["es"]`, Übersetzung **nicht vorhanden** | **`null`** | `[]` |
| `["cp_probe_missing", "title"]`, `["es"]` | `null` | `[]` |
| `["title", "cp_probe_missing"]`, `["es"]` | `null` | `[]` |
| Gegenprobe: `title` es per `translationsRegister` auf „cp-probe titolo“ gesetzt, dann `["title", "cp_probe_missing"]` | `[{key: "title", locale: "es", value: "cp-probe titolo", market: null}]` | `[]` |
| `["title"]`, `["es", "xx"]` | `null` | `[]` |

Kosten je Aufruf: requested 11, actual 10. Ergebnis: Der Aufruf wird **nicht abgelehnt**. Ein unbekannter Schlüssel erscheint weder in `field` noch als Index; er wird stillschweigend ignoriert, auch neben einem vorhandenen Schlüssel. Wenn nichts entfernt wurde, ist `translations` gleich `null`.

### I – B7: JSON-Metafeld

```graphql
mutation($m:[MetafieldsSetInput!]!){ metafieldsSet(metafields:$m){ metafields{ id namespace key type value } userErrors{ field message code } } }
# ownerId = Testprodukt, namespace cp_probe, key alt_probe, type json, value {"t":"de"}
query($id:ID!){ translatableResource(resourceId:$id){ resourceId translatableContent{ key value digest type } fr: translations(locale:"fr"){ key value outdated } } }
mutation($id:ID!,$t:[TranslationInput!]!){ translationsRegister(resourceId:$id, translations:$t){ translations{ key locale value } userErrors{ field message code } } }
```

- `translatableContent`: `[{key: "value", value: "{\"t\":\"de\"}", digest: "2f49b869…ffdd1", type: "JSON"}]`
- `translationsRegister` (fr, `{"t":"fr"}`, mit diesem `digest`): `translations: [{key: "value", locale: "fr", value: "{\"t\":\"fr\"}"}]`, `userErrors: []`
- Erneutes Lesen: `fr: [{key: "value", value: "{\"t\":\"fr\"}", outdated: false}]`

**Storefront: nicht gemessen.** Der Grund ist doppelt: Die App „Backend Connector“ hat keinen `unauthenticated_*`-Scope, es gibt also kein Storefront-Token. Zudem ist das Testprodukt auf deinen Wunsch nicht veröffentlicht, die Storefront hätte es ohnehin nicht geliefert. **Ausdrücklich:** Selbst eine Storefront-Antwort wäre nur ein Hinweis darauf, was Liquid mit `product.metafields.cp_probe.alt_probe` ausgibt, kein Beweis.

### J – B8: Storefront `products/<handle>.js`

Abgerufen im eingebauten Browser. Reines `curl` wird von der Bot-Sperre mit 403 „Verifying your connection“ abgewiesen, der Shop antwortet dann mit `local_rate_limited`. Produkt: `kumikobox-schmuckschatulle-japanisch-geschenkbox` (180 Medien, 89 verschiedene Alt-Texte), Zeit 2026-11-30T07:34:06Z. Rohdaten: `log/b8-storefront.txt`.

| Sprache | URL (Handle aus `hreflang`) | Status | Medien | `media[].alt`, Beispiel |
|---|---|---|---|---|
| de | `/products/kumikobox-schmuckschatulle-japanisch-geschenkbox.js` | 200 | 180 | „Kumikobox, Nahaufnahme“ |
| en | `/en/products/kumiko-box-jewelry-box-japanese-gift-box.js` | 200 | 180 | „Kumikobox, close-up“ |
| fr | `/fr/products/boite-kumiko-coffret-a-bijoux-japonais-boite-cadeau.js` | 200 | 180 | „Kumikobox, gros plan“ |
| it | `/it/products/scatola-kumiko-portagioie-giapponese-confezione-regalo.js` | 200 | 180 | „Kumikobox, primo piano“ |
| es | `/es/products/caja-kumiko-joyero-japones-caja-de-regalo.js` | 200 | 180 | „Kumikobox, primer plano“ |

- Mit dem deutschen Handle unter `/en/…` kommt 404.
- `cp-vg-alt-debug`: 0 Treffer auf allen fünf Sprachseiten; die Diagnose ist offenbar nicht eingeschaltet.
- Am Rand: Auf allen Fremdsprachseiten bleibt ein `<img alt>` deutsch („Drei Designvasen Eterna auf einem gläsernen Tischchen“), vermutlich ein Theme- oder Section-Bild, nicht `product.media`.
