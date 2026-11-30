# ContentPilot – Messbericht: `outdated` bei Optionen, Optionswerten und Metafeldern (30.11.2026)

## 1. Rahmen

| | |
|---|---|
| Shop | Live-Shop des Owners, `8c19f3-…` (myshopify-Domain gekürzt) |
| Zugang | Admin-Token der Custom-App «Backend Connector» (kein Token in diesem Bericht) |
| API-Version | Admin GraphQL **2026-07** |
| Fremdsprache | **en** (veröffentlicht) |
| Zeitraum | 30.11.2026, 15:17:21–15:25:43 MEZ |
| Schalter | Dev-App und Prod-App: «Texte automatisch neu übersetzen» aus, «Übersetzungen löschen» aus (Angabe des Owners vor dem Start) |
| Geschrieben | nur auf das Testprodukt `cp-probe-outdated`: Entwurf (`DRAFT`), 0 Veröffentlichungen, am Ende gelöscht |
| Rohdaten | lokal beim Owner: `D:\Dev\cp-messung\log\outdated-subres.json`, Skript `D:\Dev\cp-messung\tools\outdated_subres.py` |

## 2. Ergebnis

| Art | Ergebnis |
|---|---|
| Option (`ProductOption`, Schlüssel `name`) | **Shopify setzt `outdated`**: `true` schon bei der ersten Abfrage, 3 s nach der Änderung, und so bis 6 min |
| Optionswert (`ProductOptionValue`, `name`) | **Shopify setzt `outdated`**: ebenso sofort `true`, bis 6 min |
| Einzeiliges Text-Metafeld (`Metafield`, `value`) | **Shopify setzt `outdated`**: sofort nach `metafieldsSet`, bis 6 min. In der Gegenprobe über `productUpdate(metafields)` ebenso (nach 30 s und 2 min) |
| Kontrolle: unveränderter Optionswert `Blau` | Digest gleich, `outdated: false` in allen Abfragen |

Im Gegensatz zu den Bild-Alt-Texten markiert Shopify bei diesen drei Arten eine bestehende Übersetzung zuverlässig und sofort als veraltet. Die Regel der App, «nur bei `outdated: true` auffrischen», kann hier also greifen.

Weitere Befunde:

- **Die GIDs bleiben gleich.** Nach dem Umbenennen tragen Option, Optionswerte und Metafeld dieselbe GID wie vorher.
- **Die Übersetzungen bleiben stehen.** Shopify löscht die alten Werte («Colour», «Red», «Hello world») nicht, es markiert sie nur.
- **Die Digests sind neu.** Jeder geänderte Text hat einen neuen Digest; das Flag ist bei der ersten Abfrage schon gesetzt.

## 3. Tabelle

«Digest neu» bezieht sich auf den Stand von Schritt 4, die Ausgangslage. «Übers.» heisst: Die en-Übersetzung ist vorhanden, mit ihrem Wert.

| Art | Zeitpunkt (MEZ) | Quelltext | Digest neu | Übers. | `outdated` |
|---|---|---|---|---|---|
| Option | 4 Ausgangslage 15:17:28 | Farbe | – (`a952c8f7…`) | Colour | false |
| | 6 sofort 15:17:32 | Farbton | ja (`564b25a0…`) | Colour | **true** |
| | 6 + 30 s 15:18:02 | Farbton | ja | Colour | **true** |
| | 6 + 2 min 15:19:32 | Farbton | ja | Colour | **true** |
| | 6 + 6 min 15:23:31 | Farbton | ja | Colour | **true** |
| Optionswert Rot | 4 Ausgangslage | Rot | – (`2207deb6…`) | Red | false |
| | 6 sofort | Dunkelrot | ja (`19abf268…`) | Red | **true** |
| | 6 + 30 s / 2 min / 6 min | Dunkelrot | ja | Red | **true** |
| Optionswert Blau (Kontrolle) | 4 Ausgangslage | Blau | – (`8d55f705…`) | Blue | false |
| | 6 sofort / 30 s / 2 min / 6 min | Blau | nein | Blue | false |
| Metafeld `cp_probe.text` | 4 Ausgangslage | Hallo Welt | – (`2d2da196…`) | Hello world | false |
| | 6 sofort (nach `metafieldsSet`) | Hallo Schweiz | ja (`c11ef805…`) | Hello world | **true** |
| | 6 + 30 s / 2 min / 6 min | Hallo Schweiz | ja | Hello world | **true** |
| | 7 + 30 s 15:24:03 (nach `productUpdate`) | Hallo Zürich | ja (`12120503…`) | Hello world | **true** |
| | 7 + 2 min 15:25:33 | Hallo Zürich | ja | Hello world | **true** |

## 4. Messschritte (Abfragen ohne Token, Auszüge, Kosten)

**1 – Anlegen**, 15:17:21. Kosten: requested 18, actual 16.

```graphql
mutation($p:ProductCreateInput!){ productCreate(product:$p){ product{ id handle status
  options{ id name optionValues{ id name } } metafields(first:5){ nodes{ id namespace key type value } }
  resourcePublicationsCount{ count } } userErrors{ field message } } }
# $p = { title: "cp-probe-outdated", handle: "cp-probe-outdated", status: DRAFT,
#        productOptions: [{ name: "Farbe", values: [{name:"Rot"},{name:"Blau"}] }],
#        metafields: [{ namespace:"cp_probe", key:"text", type:"single_line_text_field", value:"Hallo Welt" }] }
```

Ergebnis: Product `…/16380582756684`, `status: DRAFT`, `resourcePublicationsCount: 0`. Die GIDs:

- Option `ProductOption/19061232238924`
- Rot `ProductOptionValue/14196766048588`
- Blau `ProductOptionValue/14196766081356`
- Metafeld `Metafield/207406523449676`

**2 – Digests**, 15:17:24. Je Ressource kostet die Abfrage requested 3, actual 3.

```graphql
query($id:ID!){ translatableResource(resourceId:$id){ resourceId
  translatableContent{ key value digest } translations(locale:"en"){ key value outdated } } }
```

**3 – Übersetzen**, 15:17:24–26. Je Aufruf requested 10, actual 10. Alle vier Echos geben den Schlüssel zurück, `userErrors: []`:

```graphql
mutation($id:ID!,$t:[TranslationInput!]!){ translationsRegister(resourceId:$id, translations:$t){
  translations{ key locale value outdated } userErrors{ field message code } } }
# Echo z.B. Option: [{ key:"name", locale:"en", value:"Colour", outdated:false }]
```

**4 – Ausgangslage**, 15:17:28: Alle vier Übersetzungen sind vorhanden, `outdated: false` (Tabelle oben).

**5 – Haupttexte ändern**, Zeitstempel 15:17:28, gesendet 15:17:29.

```graphql
mutation($p:ID!,$o:OptionUpdateInput!,$v:[OptionValueUpdateInput!]){ productOptionUpdate(productId:$p, option:$o, optionValuesToUpdate:$v){
  product{ id options{ id name optionValues{ id name } } } userErrors{ field message code } } }
# o = { id: <Option>, name: "Farbton" }, v = [{ id: <Rot>, name: "Dunkelrot" }]   -> Kosten 12/12, userErrors []
mutation($m:[MetafieldsSetInput!]!){ metafieldsSet(metafields:$m){ metafields{ id key value } userErrors{ field message code } } }
# value "Hallo Schweiz"                                                           -> Kosten 14/14, userErrors []
```

Nachlesen der GIDs (15:17:30, Kosten 8/6): Option, beide Werte und Metafeld haben dieselben GIDs wie in Schritt 1.

**6 – Nachlesen** sofort, nach 30 s, nach 2 min und nach 6 min: siehe Tabelle. Je Abfrage requested 3, actual 3.

**7 – Gegenprobe Metafeld über `productUpdate`**, 15:23:32. Das geht in 2026-07; Kosten 15/14, `userErrors: []`.

```graphql
mutation($p:ProductUpdateInput!){ productUpdate(product:$p){ product{ id metafields(first:5){ nodes{ id key value } } } userErrors{ field message } } }
# $p = { id: <Product>, metafields: [{ namespace:"cp_probe", key:"text", type:"single_line_text_field", value:"Hallo Zürich" }] }
```

Die Metafeld-GID blieb gleich. Nach 30 s und nach 2 min: neuer Digest, Übersetzung «Hello world» vorhanden, `outdated: true`.

**8 – Aufräumen**, 15:25:33: `productDelete(synchronous: true)` gibt `deletedProductId` zurück, Kosten 10/10.

## 5. Aufgeräumt: ja

Geprüft durch erneutes Lesen um 15:25:39–43:

- `node` ist `null` für das Produkt, die Option, beide Optionswerte und das Metafeld.
- `products(query:"handle:cp-probe*")` ist leer.
- Die Übersetzungen hingen an diesen Ressourcen und sind mit ihnen verschwunden.

## 6. Sonstige Auffälligkeiten

- **Keine Eingriffe der Dev-App.** Die Übersetzungswerte blieben in allen Abfragen unverändert («Colour», «Red», «Blue», «Hello world»).
- **Eine andere App hat auf das Testprodukt reagiert.** Die Antwort aus Schritt 7 listet zwei zusätzliche Metafelder `badge` und `widget`. Beide enthalten das HTML eines Bewertungs-Widgets (Klassen `jdgm-…`, also wohl die Bewertungs-App Judge.me), angelegt um 15:17:46, rund 20 s nach dem Anlegen des Produkts. Sie wurden mit dem Produkt gelöscht.
  - Das zeigt: Andere Apps schreiben auf neue Produkte, und solche Schreibvorgänge lösen ebenfalls `products/update` aus.
  - Die Messwerte berührt es nicht, denn die gemessenen Ressourcen waren nicht betroffen.
- **Die Markierung kommt sofort.** `outdated: true` war schon bei der ersten Abfrage gesetzt, 3 s nach der Änderung. Die Messauflösung reicht nicht tiefer.
- **Die Messungen unterscheiden sich in Art und Umfang.**
  - Diese Messung schrieb die Übersetzungen direkt per `translationsRegister`, mit dem Digest aus `translatableContent`.
  - Beim Bild-Alt-Text-Befund (Funktionstest vom selben Tag) hatte die App die Übersetzungen geschrieben, und Shopify setzte `outdated` dort nie.
  - Ob der Unterschied an der Ressourcenart liegt oder am Schreibweg der Übersetzung, ist **nicht gemessen**. Prüfen liesse es sich mit einem Bild-Alt-Text, dessen Übersetzung von Hand per `translationsRegister` geschrieben wird.
