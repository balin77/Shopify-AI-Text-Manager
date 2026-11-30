# ContentPilot – Funktionstest automatische Übersetzung bei Änderungen ausserhalb der App (30.11.2026)

## 1. Rahmen

| | |
|---|---|
| Shop | Live-Shop des Owners (Patis Universe). Geschrieben wurde nur auf eigene Testobjekte `cp-test-*`: Produkte als Entwurf, eine unveröffentlichte Kollektion. |
| Zugang | Admin-Token der Custom-App «Backend Connector», Mess-Helfer `D:\Dev\cp-messung\tools\gql.py`. Testskript: `D:\Dev\cp-messung\tools\cptest.py`. Rohdaten: `D:\Dev\cp-messung\log\cptest-*.json`. Kein Token in diesem Bericht. |
| App-Stand | Dev-App (Railway, Umgebung Development) auf `develop` **cbec56fc** (Merge von `claude/auto-translation-gaps`; vom Owner bestätigt). Die Railway-Kennung `3fa7171e` ist kein Commit im Repo. Die Dev-App stand vor dem Test auf «Sleeping» und wurde um 11:20 mit einem GET geweckt. |
| Prod-App | `master`. «Texte automatisch neu übersetzen» **aus**, «Übersetzungen löschen» **aus** (Angabe des Owners). Alle beobachteten Übersetzungen stammen deshalb von der Dev-App. |
| API-Version | Admin GraphQL 2026-07. Die Test-Webhook-Subscriptions wurden von Shopify mit 2026-10 ausgeliefert. |
| Datum und Zeit | 30.11.2026, 11:20–13:05 MEZ |
| Sprachen | de (primär), en, es, fr, it, alle veröffentlicht |

**Schalter in der Dev-App** (Einstellungen → KI-Anweisungen → Übersetzungen):

| Phase | «Texte automatisch neu übersetzen, wenn sich der Originaltext ändert» | «Übersetzungen löschen, wenn der Text in der Hauptsprache geändert oder gelöscht wird» | Weiteres |
|---|---|---|---|
| Teil A und C1 | an | aus | «Auch URL-Handles übersetzen» an. Tageslimit «Keine Grenze»: Die Empfehlung war ein Limit von 20; der Owner hat keines gesetzt. |
| C2 | aus | an | |
| C3 | aus | aus | Zum Schluss: Löschen an, neu übersetzen aus |

## 2. Ergebnisse

Abgefragt wurde alle 10 Sekunden. Die Zeitangaben sind deshalb auf 10 Sekunden genau, gemessen ab dem Senden der Änderung.

| Prüfung | Erwartung | Ergebnis | Bestanden | Zeit | Beleg |
|---|---|---|---|---|---|
| A1 Regel eins | Nach der ersten Titeländerung keine Alt-Übersetzung | Nach 60 s keine Übersetzung von `alt`. Auch der Titel ist nicht übersetzt (Regel eins). | ja | – | `cptest-a1.json` |
| A1 Übersetzen | Nach `fileUpdate` («Testbild B …») Übersetzung in jeder Sprache, `outdated: false` | en/es/fr/it erschienen, alle `outdated: false` | ja | ≤ 21 s | Anhang C1 |
| A2 Auffrischen | Nach `productUpdateMedia` («Testbild C …») werden die bestehenden Übersetzungen ersetzt | Die Übersetzungen von «Testbild B» blieben 5 min lang stehen, Shopify meldete sie weiter mit `outdated: false`. Die Gegenprobe mit `fileUpdate` nach 5½ min Ruhe brachte dasselbe Ergebnis. | **nein** | – | Abschnitt 3.1 |
| A3 Leeren | Übersetzungen verschwinden in allen Sprachen | Verschwunden. Die Quelle nachher: `alt` mit `value: ""` und Digest `e3b0c442…b855` (SHA-256 von ""). | ja | ≤ 12 s | Anhang C2 |
| A3 Neu setzen | «Testbild D» wird wieder übersetzt | Gesendet 15 s nach dem Entfernen durch die App: in 5 min **nicht** übersetzt. Die Gegenprobe «Testbild E» nach 5 min Ruhe wurde übersetzt. | **nein** (D), ja (E) | E: ≤ 21 s | Abschnitt 3.2 |
| A4 Option | Optionsname `cp-test-material` übersetzt | en/es/fr/it, `outdated: false` | ja | ≤ 21 s | Anhang C3 |
| A4 Optionswert | `cp-test-eiche` übersetzt | en/es/fr/it (oak/roble/chene/quercia) | ja | ≤ 21 s | Anhang C3 |
| A4 einzeiliges Metafeld | «Ein anderer Testtext» übersetzt | en/es/fr/it | ja | ≤ 22 s | Anhang C3 |
| A4 mehrzeiliges Metafeld | wird nicht übersetzt | In 125 s keine Übersetzung | ja | – | `cptest-a4.json` |
| A5 Titelbild Kollektion | Übersetzung auf der `CollectionImage`-GID, Schlüssel `alt` | en/es/fr/it, `outdated: false` | ja | ≤ 11 s | Anhang C4 |
| A5 Leeren | Übersetzungen verschwinden | Gesendet 1 s nach dem Schreibvorgang der App: in 5 min **nicht** entfernt. Die Gegenprobe nach 90 s Ruhe: entfernt. | **nein** (sofort), ja (mit Abstand) | mit Abstand: ≤ 11 s | Abschnitt 3.2 |
| A5 Auffrischen (zusätzlich) | – | «Kollektionsbild C» frischte die Übersetzungen von B nicht auf; Shopify meldete `outdated: false`. Gleicher Befund wie A2. | (nein) | – | Abschnitt 3.1 |
| A6 keine Schleife | Keine wiederholten Läufe, keine Änderung von selbst | 0 Änderungen von 11:55:55 bis 11:58:59. 17 Webhooks auf die Testobjekte, jeder passt zu einem eigenen Schreibvorgang. Nach den Übersetzungsschreibvorgängen der App kam kein Webhook. | ja | – | Anhang D |
| B Bibliotheksbild | Übersetzt nach der übernächsten Nacht | nicht geprüft: Es braucht zwei Nächte, und die Dev-App schläft auf Railway. Laut Deploy-Log stoppen ihre Zeitgeber beim Einschlafen, die nächtliche Prüfung läuft dann nicht. Es wurde keine Datei angelegt. | nicht geprüft | – | – |
| C1 an / aus | Übersetzungen werden entfernt | Erst übersetzt (≤ 24 s), dann mit 90 s Abstand geleert: entfernt | ja | ≤ 15 s | Anhang C5 |
| C2 aus / an | Übersetzungen werden entfernt | Beim Ändern keine Auto-Übersetzung (richtig, der Schalter ist aus). Übersetzungen selbst registriert und mit 90 s Abstand geleert: entfernt | ja | ≤ 11 s | Anhang C5 |
| C3 aus / aus | Übersetzungen bleiben | Nach dem Leeren blieben sie 5 min lang stehen | ja | – | Anhang C5 |
| C3 Nachholen | Nach dem Einschalten des Löschens und einer Titeländerung bleiben sie stehen | Titeländerung um 12:57:48: nach 181 s noch alle vier vorhanden | ja | – | Anhang C5 |

## 3. Abweichungen

### 3.1 Ausserhalb geänderte Bildtexte werden nicht aufgefrischt (A2, A5 «C»)

**Beobachtet:**
- Ein Bild, dessen Alt-Text schon in alle Sprachen übersetzt ist, behält nach einer Änderung von aussen die Übersetzung des alten Texts. Das gilt bei `productUpdateMedia` (11:25:34) und bei `fileUpdate` (11:31:07, mit 5½ min Abstand zum letzten Schreibvorgang der App).
- Der Quell-Digest hat sich jeweils geändert (`785b…` → `fc7c…` → `57f9…`), das Webhook kam nach 2–3 s an (Anhang D).
- Shopify meldete die alten Übersetzungen durchgehend mit `outdated: false`, auch 6 min später.
- Dasselbe gilt für das Titelbild der Kollektion: «Kollektionsbild C» um 11:51:29, die Übersetzungen von B blieben, `outdated: false`.

**Einordnung:**
- Laut CLAUDE.md (Paket 3) frischt die App eine bestehende Übersetzung nur auf, wenn Shopify genau diese als `outdated: true` meldet. Dasselbe Prinzip gilt für Paket 7.2, das Titelbild.
- Shopify setzt `outdated` bei Bild-Alt-Texten (`MediaImage`, `CollectionImage`) nach diesem Test nicht. Damit kann das Auffrischen auf diesem Weg nie auslösen.
- Folge: Wurde ein Bildtext schon einmal übersetzt und dann ausserhalb der App geändert, bleibt die Übersetzung des alten Texts dauerhaft live. Nur leere Sprachen werden gefüllt.
- **Unklar:** ob Shopify `outdated` erst nach längerer Zeit setzt (beobachtet bis 6 min) und ob es bei Titel und Beschreibung von Produkten anders ist. Dort ist das Flag laut Repo gemessen, hier wurde es nicht geprüft.

### 3.2 Eine Änderung kurz nach einem Schreibvorgang der App geht verloren (A3 «D», A5 Leeren)

**Beobachtet:**
- **A3 «D»:**
  - Die App hat um ca. 11:35:32–42 die Übersetzungen entfernt; «Testbild D» wurde um 11:35:42 gesendet.
  - Das Webhook kam um 11:35:45 an, in 5 min folgte keine Übersetzung.
  - «Testbild E» um 11:41:06, nach 5 min Ruhe, wurde nach ≤ 21 s übersetzt.
- **A5:**
  - Die App hat um ca. 11:46:07 die Übersetzungen von «Kollektionsbild B» geschrieben; das Leeren folgte um 11:46:08.
  - Das Webhook kam um 11:46:09 an, in 5 min wurde nichts entfernt.
  - Dasselbe Leeren um 11:55:37, nach 90 s Ruhe, entfernte nach ≤ 11 s.
- **A2:** Der erste Versuch lag ebenfalls nur 7 s nach dem Schreibvorgang der App. Massgebend ist dort aber Abschnitt 3.1, weil auch die Gegenprobe mit Abstand nicht auffrischte.

**Einordnung:**
- Die App steht nach eigenen Schreibvorgängen etwa 30 s lang zurück (Sperren `altTextSyncShieldId`, `mediaAltLockId`, `featuredAltLockId`). Laut CLAUDE.md tut sie das «ohne eine Baseline anzufassen».
- Eine echte Änderung von aussen in diesem Zeitfenster wird deshalb nicht bearbeitet. Bei Bildtexten kommt das nächste Ereignis erst mit der nächsten Änderung, die Übersetzung bleibt also bis dahin falsch oder fehlt.
- Ein Skript, das zwei Bildtexte desselben Produkts kurz hintereinander schreibt, kann das auslösen. Ebenso ein Händler, der kurz nach einer automatischen Übersetzung nachbessert.
- **Unklar:** ob die Ursache das Zeitfenster der Sperre ist oder ein noch laufender Lauf (In-Flight-Warteschlange). Prüfen lässt sich das im Tab Aufgaben der Dev-App: gibt es zu `cp-test-produkt` um 11:35:45 und zu `cp-test-kollektion` um 11:46:09 einen Eintrag, und mit welchem Ergebnis? Die Rückmeldung des Owners steht noch aus.

### 3.3 Hinweise ohne Abweichung

- Der Titel von `cp-test-produkt` wurde nach der ersten Titeländerung nicht übersetzt. Das ist Regel eins; eine zweite Titeländerung wurde nicht getestet.
- Um 12:57:48 + 170 s antwortete eine Abfrage mit `INTERNAL_SERVER_ERROR` von Shopify. Sie zählt nicht als Ergebnis; die Abfragen davor und danach sind eindeutig.
- Die Übersetzungen tragen für `fr`/`es` Sonderzeichen (z.B. «boîte»). In der Konsolenausgabe erscheinen sie als �, das ist nur die Darstellung der Konsole.

## 4. Abräum-Protokoll

| Objekt | ID | Abgeräumt durch | Prüfung durch erneutes Lesen |
|---|---|---|---|
| Produkt `cp-test-produkt` (DRAFT) mit Bild, Option `cp-test-material`/`cp-test-eiche`, Metafeldern `cp_test.text`, `cp_test.lang` | `Product/16379840790860`, `MediaImage/78441714581836`, `ProductOption/19060333838668`, `ProductOptionValue/14193742577996`, `Metafield/207386612924748`, `Metafield/207386612957516` | `productDelete(synchronous: true)` | alle `node` = null |
| Produkte `cp-test-c1`, `cp-test-c2`, `cp-test-c3` (DRAFT) mit je einem Bild | `Product/16380001255756`, `Product/16380094710092`, `Product/16380113944908` und ihre `MediaImage` | `productDelete(synchronous: true)` | alle `node` = null |
| Kollektion `cp-test-kollektion` (0 Veröffentlichungen) mit Titelbild | `Collection/703779045708`, `CollectionImage/1833337585996` | `collectionDelete` (`deletedCollectionId` zurück) | Kollektion `node` = null; die `CollectionImage`-GID antwortet mit `RESOURCE_NOT_FOUND` |
| Webhook-Subscriptions PRODUCTS_UPDATE, COLLECTIONS_UPDATE → Quick-Tunnel | `WebhookSubscription/2624019497292`, `…/2624019530060` | `webhookSubscriptionDelete` | `node` = null; keine Subscription mit `trycloudflare` mehr |
| Selbst registrierte Übersetzungen (C2, C3) | – | mit den Produkten gelöscht | – |
| Quick-Tunnel und Empfänger | – | beendet (Sitzungsende, danach nicht neu gestartet) | `127.0.0.1:8765` antwortet nicht; kein `cloudflared.exe` aktiv |

Suche nach dem Abräumen: `files(filename:cp-test*)`, `products(handle:cp-test*)` und `collections(handle:cp-test*)` sind alle leer.

Kein bestehendes Objekt des Shops wurde verändert.

**Offen beim Owner:**
- Die Schalter der Dev-App stehen jetzt auf «Löschen an, neu übersetzen aus». Vor dem Test standen sie auf «neu übersetzen an, Löschen aus, Handles an, keine Grenze».
- Falls die Dev-App wieder automatisch übersetzen soll: Das gilt für den ganzen Live-Shop, und ohne Tageslimit läuft die nächtliche Prüfung ungebremst.

## 5. Anhang

### A Abfragen

```graphql
# Beobachtung (pro Ressource, alle 10 s)
query($id:ID!){ translatableResource(resourceId:$id){ resourceId translatableContent{ key value digest }
  ten: translations(locale:"en"){ key value outdated } tes: translations(locale:"es"){ key value outdated }
  tfr: translations(locale:"fr"){ key value outdated } tit: translations(locale:"it"){ key value outdated } } }

# Änderungen
mutation($f:[FileUpdateInput!]!){ fileUpdate(files:$f){ files{ id alt fileStatus } userErrors{ field message code } } }
mutation($p:ID!,$m:[UpdateMediaInput!]!){ productUpdateMedia(productId:$p, media:$m){ media{ id alt status } mediaUserErrors{ field message code } } }
mutation($p:ProductUpdateInput!){ productUpdate(product:$p){ product{ id title updatedAt } userErrors{ field message } } }
mutation($p:ID!,$o:OptionUpdateInput!,$v:[OptionValueUpdateInput!]){ productOptionUpdate(productId:$p, option:$o, optionValuesToUpdate:$v){ product{ id } userErrors{ field message code } } }
mutation($m:[MetafieldsSetInput!]!){ metafieldsSet(metafields:$m){ metafields{ id key value } userErrors{ field message code } } }
mutation($i:CollectionInput!){ collectionUpdate(input:$i){ collection{ id image{ id altText } } userErrors{ field message } } }
mutation($id:ID!,$t:[TranslationInput!]!){ translationsRegister(resourceId:$id, translations:$t){ translations{ key locale value } userErrors{ field message code } } }
```

### B Zeitachse (MEZ)

| Zeit | Ereignis |
|---|---|
| 11:24:02 | `cp-test-produkt` angelegt (Bild «Testbild A», Option, zwei Metafelder) |
| 11:24:05 | Titel → «cp-test-produkt v2» |
| 11:25:06 | `fileUpdate` alt → «Testbild B, eine Holzbox auf dem Tisch» |
| 11:25:27 | en/es/fr/it vorhanden |
| 11:25:34 | `productUpdateMedia` alt → «Testbild C, eine Vase am Fenster»; Webhook 11:25:36; keine Auffrischung |
| 11:31:07 | `fileUpdate` alt → «Testbild C2, …»; Webhook 11:31:10; keine Auffrischung, `outdated: false` |
| 11:35:27 | `fileUpdate` alt → ""; 11:35:42 Übersetzungen weg |
| 11:35:42 | `fileUpdate` alt → «Testbild D»; Webhook 11:35:45; nicht übersetzt |
| 11:41:06 | `fileUpdate` alt → «Testbild E, ein Stifthalter aus Holz»; 11:41:26 übersetzt |
| 11:42:20 | Option → `cp-test-material`/`cp-test-eiche`, Metafelder geändert; 11:42:41 alle übersetzt (ausser `lang`) |
| 11:44:56 | Kollektion angelegt, Bild «Kollektionsbild A»; Titeländerung |
| 11:45:57 | alt → «Kollektionsbild B»; 11:46:07 übersetzt |
| 11:46:08 | alt → ""; nicht entfernt |
| 11:51:29 | alt → «Kollektionsbild C …»; keine Auffrischung |
| 11:55:37 | alt → ""; 11:55:48 entfernt |
| 11:55:55–11:58:59 | A6: keine Änderung |
| 11:59–12:03 | C1: übersetzt (12:00:48), geleert 12:02:27, entfernt 12:02:43 |
| 12:31–12:36 | C2: geleert 12:35:34, entfernt 12:35:45 |
| 12:45–12:54 | C3: geleert 12:48:40, nach 5 min noch da |
| 12:57:48 | C3: Löschen an, Titel → «cp-test-c3 v3»; nach 181 s noch da |

### C Antwort-Auszüge

**C1 – A1, 11:25:27, `MediaImage/78441714581836`, `alt`:**
```json
{"en": {"value": "Test image B, a wooden box on the table", "outdated": false},
 "es": {"value": "Imagen de prueba B, una caja de madera sobre la mesa", "outdated": false},
 "fr": {"value": "Image test B, une boîte en bois sur la table", "outdated": false},
 "it": {"value": "Immagine di prova B, una scatola di legno sul tavolo", "outdated": false}}
```

**A2 Endstand (11:30:44) und A2b (11:35:16):**
```json
{"source": {"key": "alt", "value": "Testbild C2, eine graue Vase am offenen Fenster", "digest": "57f999b7…f3ce"},
 "loc": {"en": {"value": "Test image B, a wooden box on the table", "outdated": false}, "...": "es/fr/it ebenso"}}
```

**C2 – A3 nach dem Leeren:** `{"source": {"key": "alt", "value": "", "digest": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}, "loc": {"en": null, "es": null, "fr": null, "it": null}}`

**C3 – A4 (11:42:41/42):** Option `en/es: cp-test-material, fr: cp-test-materiau, it: cp-test-materiale`; Wert `cp-test-oak / cp-test-roble / cp-test-chene / cp-test-quercia`; Metafeld `Another test text / Otro texto de prueba / Un autre texte de test / Un altro testo di prova`; `lang`: alle null.

**C4 – A5 (11:46:07, `CollectionImage/1833337585996`):** `Collection image B / Imagen de colección B / Image de collection B / Immagine della collezione B`, alle `outdated: false`.

**C5 – Teil C:**
- C1 12:00:48: «Image c1 B, a wooden table in the garden …»; 12:02:43: alle null.
- C2 nach `translationsRegister` mit Digest `c7e641d0…754c`: `cp-test <locale> alt`; 12:35:45: alle null.
- C3 nach `translationsRegister` mit Digest `f98a60a8…bcf`; nach dem Leeren und nach der Titeländerung unverändert `cp-test <locale> alt`.

### D Empfangene Webhooks (Test-Subscription, API 2026-07, ausgeliefert als 2026-10)

| Empfangen | Thema | Ressource | `updated_at` | Auslöser (eigener Schreibvorgang) |
|---|---|---|---|---|
| 11:24:05 | products/update | Product …790860 | 11:24:03 | Anlegen / Medium |
| 11:24:06 | products/update | dito | 11:24:05 | Titeländerung |
| 11:24:07 | products/update | dito | 11:24:05 | Medienverarbeitung |
| 11:24:09 | products/update | dito | 11:24:07 | Medienverarbeitung |
| 11:25:09 | products/update | dito | 11:25:07 | `fileUpdate` B |
| 11:25:36 | products/update | dito | 11:25:35 | `productUpdateMedia` C |
| 11:31:10 | products/update | dito | 11:31:08 | `fileUpdate` C2 |
| 11:35:30 | products/update | dito | 11:35:28 | `fileUpdate` leer |
| 11:35:45 | products/update | dito | 11:35:43 | `fileUpdate` D |
| 11:41:09 | products/update | dito | 11:41:06 | `fileUpdate` E |
| 11:42:21 | products/update | dito | 11:42:19 | `productOptionUpdate` |
| 11:42:23 | products/update | dito | 11:42:21 | `metafieldsSet` |
| 11:44:58 | collections/update | Collection …045708 | 11:44:56 | Titeländerung |
| 11:45:58 | collections/update | dito | 11:45:57 | alt B |
| 11:46:09 | collections/update | dito | 11:46:07 | alt leer |
| 11:51:31 | collections/update | dito | 11:51:29 | alt C |
| 11:55:38 | collections/update | dito | 11:55:36 | alt leer |

Die Übersetzungsschreibvorgänge der App (u.a. 11:25:27, 11:41:26, 11:42:41, 11:46:07) lösten kein Webhook aus.

Die Zuordnung «Anlegen / Medium» und «Medienverarbeitung» zu den vier Webhooks um 11:24 ist eine Deutung: Shopify schickt beim Anlegen mit Medium mehrere `products/update`.

Für Teil C war der Tunnel nicht mehr aktiv; dort gibt es keine Webhook-Liste.

## 6. Stand nach Korrektur (30.11.2026, Branch `claude/atg-test-fixes`)

Der Bericht oben bleibt unverändert; dieser Abschnitt hält fest, was daraus geworden ist.

| Befund | Behandlung |
|---|---|
| 3.1 Bild-Alt-Texte werden nicht aufgefrischt (A2, A5 «C») | Behoben für Produktbilder, Bibliotheksdateien (Paket 3 und nächtlicher Bilderdurchgang) und das Titelbild von Kollektion und Artikel (Paket 7.2). Entscheid des Besitzers: «Der Beweis reicht.» Ein bewiesen geänderter Alt-Text (gespeicherter Fingerabdruck, neuer Fingerabdruck, Text nicht leer) übersetzt eine bestehende globale Übersetzung neu, auch wenn Shopify sie nicht als veraltet meldet. Ersatzschutz: Der Wert der bestehenden Übersetzung wird bei der Erkennung festgehalten und unmittelbar vor dem Schreiben neu gelesen; ist er inzwischen ein anderer, oder hat sich der Quell-Fingerabdruck erneut bewegt, wird für diese Sprache nichts geschrieben. Eine bewiesene Auffrischung wird nie gelöscht, auch wenn die KI ausfällt. Optionen, Optionswerte und Metafelder bleiben bei «nur bei `outdated`»: Dort ist nicht gemessen, ob Shopify das Flag setzt (Messvorschlag in KNOWN_ISSUES). Inhaltsflächen (Titel, Beschreibung usw.) und Wertflächen unverändert. |
| 3.2 Änderung kurz nach eigenem Schreibvorgang geht verloren (A3 «D», A5 Leeren) | Behoben durch eine verzögerte Nachprüfung: Steht eine Erkennung wegen einer Sperre oder des Fünf-Minuten-Fensters zurück, plant sie einmal den normalen Abgleich des Produkts, der Kollektion oder des Artikels nach Ablauf des Fensters (45 s; beim Fünf-Minuten-Fenster nach dessen Ende). Höchstens drei Versuche, pro Shop 50 gleichzeitig. Der Zeitgeber liegt im Arbeitsspeicher; Restrisiken (Neustart, Kollektionsbild/Artikel/Optionen ohne Nachtabgleich, Zusatzkosten nach jedem Speichern) stehen in KNOWN_ISSUES. Die Frage aus 3.2, ob Sperrfenster oder laufender Lauf die Ursache war, ist im Code beantwortet: Es war das Sperrfenster (der Eingang stand zurück, ohne später wiederzukommen). |
| B Bibliotheksbild | Weiterhin nicht geprüft. Die Dev-App schläft auf Railway, ihre Zeitgeber stoppen; der nächtliche Abgleich läuft dort nicht (KNOWN_ISSUES). |
| Offen für den Besitzer | Markt-Überschreibungen von Bild-Alts bei bewiesener Änderung (bleiben stehen, weil Shopify sie nie als veraltet meldet); Messung `outdated` bei Optionen und Metafeldern. |
