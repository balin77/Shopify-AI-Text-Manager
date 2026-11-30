# Prompt: Lücken der automatischen Übersetzung schliessen

Dieser Prompt ist für eine Online-Sitzung (claude.ai/code) gedacht. Er setzt voraus, dass der Branch `claude/auto-translation-gaps` gepusht ist. Darauf liegen dieser Prompt und der Bericht [AUTO_TRANSLATION_GAPS.md](AUTO_TRANSLATION_GAPS.md).

---

## Auftrag

Arbeitsverzeichnis: das Repo ContentPilot, Branch `claude/auto-translation-gaps` (abgezweigt von `develop`). Arbeite auf diesem Branch oder auf einem davon abgezweigten Branch. Antworte auf Deutsch, in Schweizer Schreibweise ("ss", nie "ß").

### Hintergrund

ContentPilot ist eine eingebettete Shopify-App (React Router, Prisma, Polaris). Auf dem Max-Plan übersetzt sie geänderte Inhalte automatisch neu (`autoTranslateExternalChanges`). Ein Kunde (Max-Plan, Sprachen de primär, en, fr, it, es) hat die deutschen Alt-Texte von rund 2600 Produktbildern per Admin-API (`fileUpdate`) geändert. Er hat die Übersetzungen selbst geschrieben, weil ContentPilot solche Änderungen von aussen nicht bemerkt. Die Analyse hat das bestätigt und weitere Lücken gefunden, auch bei Alt-Texten, die IN der App geändert werden.

**Lies zuerst vollständig:**
1. `docs/reviews/AUTO_TRANSLATION_GAPS.md` – der Bericht mit allen Befunden, Belegen (Datei:Zeile) und dem Lösungsvorschlag. Die Zeilennummern stammen vom Stand `develop` 2ace1aa8. Prüfe jede vor dem Ändern nach, sie können sich verschoben haben.
2. `CLAUDE.md` – vor allem die Invarianten zu Übersetzungen: Echo-Regel, "A webhook-less type is repaired by its own SAVE", `PrimaryDigestBaseline` mit Regel eins ("kein gespeicherter Digest ⇒ nichts übersetzen"), die Bremse (Existenzabfrage, Compare-and-swap, Tageslimit), die Retry-Liste, die Locks in `translation-locks.shared.ts`, die Bibliotheks-Alt-Regeln. Ausserdem die Arbeitsvereinbarung am Schluss.
3. `docs/reference/KNOWN_ISSUES.md` – was unter "Entschieden: bleibt so" steht, bleibt so.

### Selbständig arbeiten

Setze ALLE Pakete unten um, auch Paket 7, und zwar ohne mein Zutun, bis alles erledigt ist. Warte nicht zwischen den Paketen auf eine Bestätigung.

Frag nur bei wichtigen Punkten zwischendurch nach:
- eine neue Shopify-Scope (sie erzwingt eine erneute Zustimmung aller Händler)
- eine Schema-Migration, die Daten löscht oder umschreibt
- eine Abweichung von einer Invariante in CLAUDE.md oder von einem Eintrag unter "Entschieden: bleibt so"
- eine Entscheidung, die das Verhalten für Händler sichtbar ändert und im Bericht nicht vorgezeichnet ist

Alles andere entscheidest du selbst, begründest es im Commit bzw. im Code und arbeitest weiter. Wo eine Messung am Shop fehlt, baust du die Messung, baust die Funktion sicher für beide Ergebnisse und machst weiter. Du wartest nicht auf das Messergebnis.

### Arbeitsweise (verbindlich, aus CLAUDE.md)

- **Sonnet-Agenten programmieren, Opus-Agenten prüfen.** Nach jedem Paket prüft ein unabhängiger Opus-Agent den Diff. Ein Reviewer prüft nie seine eigene Arbeit. Die Befunde gehen zurück an den Programmierer, danach prüft ein frischer Opus-Agent erneut. Das wiederholt sich, bis kein kritischer Befund mehr übrig ist: Datenverlust, falscher Write, kaputter Speicherweg, Sicherheits- oder Plan-Lücke, Verletzung einer Invariante.
- **Nichts still fallen lassen.** Jeder nicht behobene Befund – auch Nebenbefunde, die beim Programmieren auffallen – kommt am Ende als Liste an mich (was, wo, wie schwer, ungefähre Kosten) UND in `docs/reference/KNOWN_ISSUES.md`. Ein behobener Eintrag dort wird im selben Commit entfernt.
- **Keine neuen Routen**, wenn eine bestehende erweitert werden kann.
- **Kunden-Anleitung:** Jede Änderung, die ein Händler bemerkt (z.B. dass Alt-Texte nun auch nach Änderungen im Shopify-Admin übersetzt werden), aktualisiert die Anleitung unter `app/i18n/marketing/guide/` (de, en, es). Aus Händlersicht geschrieben, ohne technische Begriffe.
- **CLAUDE.md nachführen:** Jede neue übergreifende Regel kommt in CLAUDE.md, knapp und im Stil der bestehenden Invarianten.
- **Vor jedem Commit grün:** `npm run typecheck`, `npm run lint:hooks`, `npm run test`, `npm run build`.
- **GraphQL-Dokumente:** keine Kommentare und kein Nicht-ASCII zwischen den Backticks (`graphql-document-hygiene.test.ts`).
- **Am Ende:** einen Pull Request gegen `develop` öffnen, nicht mergen. Die PR-Beschreibung nennt jedes Paket, die Testabdeckung, was NICHT gemessen werden konnte und die Liste der offenen Befunde.

### Was du online NICHT kannst – und wie du damit umgehst

Du hast keinen Zugriff auf einen echten Shop. Zwei Fragen aus dem Bericht lassen sich nur dort beantworten:
- **(M-a)** Löst ein `fileUpdate` auf den Alt-Text eines Produktbildes den Webhook `products/update` aus?
- **(M-b)** Wie schnell zeigt `translatableResource` einen neuen Alt-Text nach `fileUpdate` / `productUpdateMedia`?

Baue dafür eine **Messung in die bestehende Probe-Route** (`app/routes/api.translation-probe.tsx`, Settings → Probes → Translation, neuer `kind`). Keine neue Route. Die Messung soll:
- auf einem Produktbild den Alt-Text per `fileUpdate` ändern,
- den Rücklese-Verlauf protokollieren,
- den alten Wert wiederherstellen,
- und anzeigen, ob in `WebhookLog` innerhalb von 60 s ein `PRODUCTS_UPDATE` für das Produkt angekommen ist.

Ich führe die Messung später selbst aus; warte nicht darauf. Baue Stufe 1 so, dass sie bei einem negativen Ergebnis von M-a nicht schadet. Dann übernimmt Stufe 2 die Erkennung. Schreibe in CLAUDE.md und im Code ausdrücklich "NICHT gemessen", bis ich das Ergebnis melde.

Prüfe ausserdem an Shopifys öffentlichem Schema (`https://shopify.dev/admin-graphql-direct-proxy/<version>`, ohne Token), ob es in 2026-07 oder einer neueren stabilen Version inzwischen einen Medien- oder Datei-Webhook oder `TRANSLATABLE_CONTENT_UPDATE` gibt. Stand 2026-11-29: nur in `unstable`.

---

## Pakete, in dieser Reihenfolge

Jedes Paket ist ein eigener Commit, oder mehrere, mit eigener Review-Schleife.

### Paket 0 – Variantengalerie zeigt deutsche Alt-Texte im Storefront (Bericht §4b)

Kundensichtbar und unabhängig von allem anderen, daher zuerst.

**Befund:** Das Embed `extensions/storefront/blocks/variant-gallery-embed.liquid` gibt drei Arten von Alt-Text aus:
- Galeriebilder aus `custom.variant_gallery`: `item.alt` aus dem Metafeld-Dateiobjekt. Auf `/fr/` erscheint der deutsche Text, obwohl die französische Übersetzung registriert und nicht veraltet ist.
- Hauptbild der Variante (`variant.featured_image`): bekommt nie seinen Alt-Text, sondern nur den Variantentitel (`fb: variant.title`, ohne `alt:`).
- Der ältere Block `blocks/variant-gallery.liquid`: nimmt für alle Bilder nur Varianten- oder Produkttitel.

**Bereits am Shop geprüft** (Owner, 2026-11-29; Details im Bericht §4b unter "Nachträglich geprüft"):
- Die gemeldete Masszeichnung `gid://shopify/MediaImage/73182620549452` steht in `product.media` UND in `custom.variant_gallery` aller 12 Farbvarianten.
- `/fr/products/porte-crayons-tacta.js` (aus `product.media`) liefert ihren französischen Alt-Text. Die Galerie zeigt auf derselben Seite Deutsch, im `<img>`, im Thumbnail und in der JSON-Insel.
- Ursache eingegrenzt auf `item.alt` aus dem Metafeld.
- Noch offen sind zwei Punkte:
  - ob `item.id` im Liquid dieselbe numerische ID wie `product.media` liefert;
  - woher das Variantenbild seinen Alt-Text „Porte-stylos Tacta en Candy“ hat. Laut Code übergibt das Embed nur `variant.title`. Wird dieses Bild vom Theme gerendert statt vom Embed?

Die Lösung über `product.media` ist damit der Hauptweg. Das Metafeld-`item.alt` ist nur noch Rückfall für Dateien, die nicht in `product.media` stehen.

**Umsetzung:**
1. **Messung bauen.** Sie gibt mindestens aus:
   - `{{ item.id }}` neben `{{ product.media | map: 'id' | join: ',' }}`
   - `alt` und `id` von `variant.featured_media` bzw. `variant.featured_image`
   - die Herkunft (Embed oder Theme) des Hauptbilds Für mich zum Ausführen; du wartest nicht darauf. Kein Theme-Code des Händlers wird angefasst (CLAUDE.md: "The app never edits the merchant's theme CODE").
   - Am besten als Diagnose im App-Embed selbst, hinter einem Debug-Schalter, oder als Anleitung für ein unveröffentlichtes Test-Theme.
   - Sie zeigt auf einer Fremdsprachen-Seite für jedes Galeriebild nebeneinander: `item.id`, `item.alt`, und `alt` und `id` des passenden Eintrags in `product.media`.
   - So klären sich zwei Fragen: Lokalisiert Liquid den Alt-Text von `file_reference`-Metafeldern? Stimmen die IDs überein?
2. **Embed ändern.**
   - Für jedes Bild-Item den Eintrag in `product.media` mit gleicher ID suchen (`product.media | where: 'id', item.id | first`) und dessen `alt` nehmen. Nur ohne Treffer `item.alt`.
   - Das Hauptbild bekommt `alt: variant.featured_image.alt` mit dem Variantentitel als Rückfall.
   - Den älteren Block `variant-gallery.liquid` gleich behandeln, sofern er noch ausgeliefert wird.
   - Ist die ID-Gleichheit nicht gemessen, so bauen, dass ein Fehlschlag auf das heutige Verhalten zurückfällt, nie auf einen leeren Alt-Text.
3. **Bibliotheksdateien** (nicht in `product.media`). Liquid hat dafür keine lokalisierte Quelle; siehe die drei Möglichkeiten im Bericht §4b.
   - Baue die Messung für Möglichkeit 1: Löst der Storefront die Übersetzung eines JSON-Metafelds auf?
   - Setze die gewählte Möglichkeit um, falls sie ohne zweiten Spiegel auskommt. Sonst begründet in KNOWN_ISSUES.
   - Eine neue App-eigene Metafeld-Konvention ist eine wichtige Entscheidung: frag mich vorher.
4. **Pflichten:**
   - Liquid-Budget einhalten: `npm run minify:blocks`, Grenze 100 KiB.
   - `tests/unit/liquid-minify-render-parity.test.ts` muss grün bleiben.
   - Einen liquidjs-Rendertest ergänzen, der zeigt: das Galeriebild nimmt den `product.media`-Alt, das Hauptbild seinen eigenen Alt, und ohne Treffer gilt der Rückfall.
   - Kommentare in den Blocks und Snippets aktuell halten.
   - Deployen musst du nicht. Das Deploy (`npm run deploy`) mache ich.

### Paket 1 – Stiller Verlust bei Alt-Läufen (H2, H3)

**H2.** Alt-Übersetzungsläufe werden nie wiederholt (`retryableTarget` in `stale-translation-sync.server.ts`, Ausschluss über `translateAs`/`mirror`). Startet ein Lauf gar nicht (`startFailed`) oder wirft er, bleibt die alte Übersetzung live.
- Ziel: Was ein Alt-Lauf nicht liefern konnte, geht nicht verloren.
- Variante A: Die Retry-Liste (`translation-retry.server.ts`) lernt Alt-Ziele (Produktbild-Alt über MediaImage-GID, Featured-Alt, Bibliotheks-Alt). `retryAutoTranslation` muss sie mit dem richtigen Spiegel und Werte-Prompt wieder aufbauen können.
- Variante B, falls A zu gross ist: Bei `startFailed` und bei einer geworfenen Ausnahme wird die Lösch-Einstellung des Händlers angewendet, wie bei einzelnen fehlgeschlagenen Einträgen. Dazu eine sichtbare Meldung am Task.
- Entscheide begründet und dokumentiere die Wahl.
- Die Managed-KI-Regel bleibt unangetastet: Eine Verweigerung löscht nichts (`stale-repair-refusal-abort.test.ts`).

**H3.** Im Produkt-Editor werden die Alt-Texte vor `updatePrimaryProduct` geschrieben (`update.actions.ts`, `handleUpdateProduct`). Kehrt `updatePrimaryProduct` wegen eines Fehlers vorzeitig zurück, läuft keine Alt-Reparatur.
- Ziel: Für jeden bestätigt geschriebenen Alt-Text läuft die Reparatur, unabhängig vom Ausgang des Produkt-Updates.
- Tests für beide Fälle.

### Paket 2 – Hintergrund-Sync entwertet den Drift-Sweep (F-A)

`BackgroundSyncService.syncAll()` läuft bei aktiven Händlern etwa jede Minute. `syncSinglePageInternal` setzt dabei den `digest` jeder Übersetzungszeile auf den aktuellen Primär-Digest (`background-sync.service.ts`, um Zeile 600-628). Richtlinien vermutlich ebenso, Artikel prüfen.

Folge: Eine im Admin geänderte Seite ist für den nächtlichen Sweep nicht mehr als geändert beweisbar. Bestehende Übersetzungen bleiben veraltet.

- Schreibe ZUERST einen Test, der das Problem zeigt: Seite im Mock geändert, `syncAll`, dann `scanTranslationDrift` → erwartet eine Übergabe.
- Behebe es, eine von drei Möglichkeiten:
  - Der Hintergrund-Sync überschreibt bestehende Digests nicht.
  - Er ruft vor dem Überschreiben dieselbe Abgleichslogik auf (`reconcileTranslations: true`, mit der Brems- und Budget-Logik).
  - Er lädt die Baseline vorher und gibt sie weiter.
- Achte auf die Kosten: Der Sync läuft minütlich. Ein Abgleich pro Seite und Minute darf keine KI-Läufe vervielfachen (In-Flight-Map, Claim, Tageslimit).

### Paket 3 – Externe Produktbild-Alt-Texte über `products/update` (Stufe 1)

Siehe Bericht §4 "Stufe 1". Kurzfassung:
- In `fetchImageAltTranslations` (`product-sync.service.ts`) zusätzlich `translatableContent { key value digest }` und `outdated` lesen. Das kostet keinen zusätzlichen Aufruf.
- Basislinie in `PrimaryDigestBaseline`, eine Zeile pro MediaImage-GID (`resourceType: "MediaImage"`, Map `{ alt: digest }`). Kein Schema-Umbau.
- **Regel eins:** Kein gespeicherter Digest ⇒ nur schreiben, nichts übersetzen. Der volle Produkt-Sync legt die Basislinien nur neu an (`skipDuplicates`). Ein Test pinnt das: leere Tabelle plus geänderter Text ⇒ null Übersetzungen.
- Bei verschobenem Digest: Leere Sprachen füllen (Existenz bei Shopify prüfen, nie überschreiben). Bestehende Übersetzungen nur auffrischen, wenn Shopify sie `outdated: true` meldet.
- **Bremse wie die zweite Einfahrt:** Tageslimit zuerst lesen, Existenzabfrage, Compare-and-swap auf der Basislinie, danach erst eine Budget-Einheit.
- **Kollision mit eigenen Saves:**
  - Jede Alt-Reparatur der App schreibt den neuen Alt-Digest in die Basislinie (wie `reconcileAfterPrimarySave` für Inhalte), sonst beweist das Echo-Webhook die eigene Änderung ein zweites Mal.
  - Abbruch bei `isTranslationRecentlySaved` von `altTextLockId`, `mediaAltLockId`, `altTextSyncShieldId`.
  - Lock pro Bild: `mediaAltLockId`.
- **Doppelte KI-Kosten vermeiden** (der Fall des Kunden: das Skript schreibt Deutsch und dann die Übersetzungen): unmittelbar vor dem Registrieren pro Sprache erneut prüfen, ob sie noch leer ist.
- Tests: eigenes Speichern löst keinen zweiten Lauf aus; Massenänderung respektiert das Tageslimit; ein fehlgeschlagenes Lesen einer Sprache füllt diese Sprache nicht.

### Paket 4 – Bibliotheksbilder neu übersetzen (H1)

`library-alt-repair.server.ts` löscht nur. Mit automatischer Übersetzung an soll es neu übersetzen, wie der Bulk-Editor es über die `libraryImageAlt`-Oberfläche schon tut (`bulk-editor/retranslate.server.ts`).
- Wiederverwende dieselbe Reparatur, keine zweite Implementierung.
- Betroffene Aufrufer: `saveImageAltTextPrimary`, SKU-Generator, Vorlagen anwenden.
- Prüfe dabei L2, die uneinheitliche Bibliotheks-Erkennung zwischen `isLibraryOnlyMedia` und `snapshotLibraryAlts`. Variantengalerie-Dateien mit `usageKind "unknown"` müssen konsistent auf einem Weg landen.

### Paket 5 – Drift-Sweep für `MEDIA_IMAGE` (Stufe 2)

Siehe Bericht §4 "Stufe 2".
- Eigener Durchgang in `translation-drift-scan.server.ts`, nicht einfach in `SCANNED_TYPES` aufnehmen.
- Nur `translatableContent` lesen, Seitengrösse 250, Cursor über Nächte fortsetzen, falls die Seitengrenze erreicht wird.
- Sprachübersetzungen nur für verschobene Bilder nachladen.
- Übergabe pro Produkt gruppiert (Produktbild) bzw. an die Reparatur aus Paket 4 (Bibliotheksbild).
- Deckel an das Tageslimit des Händlers koppeln, sonst dauern 2600 Bilder rund 100 Nächte.
- Dieselbe Basislinie wie Paket 3.
- Kosten im Code begründen (Ziel unter 1000 Punkten pro Abfrage).

### Paket 6 – Mittlere Befunde, soweit günstig

Aus Bericht §3, in dieser Priorität:
- **M1:** Sperren-Kollision Produkt-Editor.
- **M4:** Fehlgeschlagenes Lesen der Shop-Sprachen. Mindestens erneut versuchen oder auf die Retry-Liste setzen, statt still nichts zu tun.
- **M9:** Invalidierung im Bulk-Editor hängt an der Cache-Aktualisierung.
- **M6:** Bulk-Löschen nur bei lokalem Spiegel.
- **M5, M3, M8**, danach die niedrigen Befunde L1–L5.

Alle mittleren und niedrigen Befunde werden behoben. In KNOWN_ISSUES kommt nur, was sich nachweislich nicht sinnvoll beheben lässt, mit Begründung.

Ausserdem: ein Test, der ALLE deutschen Alt-Schreibstellen (`productUpdateMedia`, `fileUpdate` mit `alt`) im Code aufzählt und für jede eine Reparatur verlangt, nach dem Muster von `translation-write-guard.test.ts`.

### Paket 7 – Weitere Ressourcen, die von aussen geändert werden

Aus Bericht §2. Für jeden Punkt gilt dasselbe Grundmuster wie in Paket 3 und 5:
- Digest-Basislinie mit Regel eins
- nur füllen bzw. auffrischen, wenn `outdated` es belegt
- Bremse und Tageslimit
- eigene Saves schreiben die Basislinie mit
- Locks aus `translation-locks.shared.ts`

1. **Optionen, Optionswerte, Produkt-Metafelder über `products/update`.**
   - Digest und `outdated` beim Lesen der Sub-Ressourcen mitnehmen (`product-sync.service.ts`, Sub-Ressourcen-Abfrage).
   - Reparatur über die bestehende Sub-Ressourcen-Reparatur mit `subResourceLockId`.
   - Nur einzeilige Metafeld-Texte übersetzen (`isBatchTranslatableValueType`).
2. **Kollektions- und Artikelbild-Alt von aussen.**
   - `content-sync.service.ts` nimmt den Featured-Alt bisher aus dem Abgleich aus (`ownTranslations`). Er soll über die bestehende Featured-Alt-Reparatur abgeglichen werden.
   - Lock: `featuredAltLockId`.
3. **Metaobjekte über den Webhook `metaobjects/update`** (existiert in 2026-07).
   - Zuerst prüfen, ob `read_metaobjects` in beiden TOMLs und in `SHOPIFY_SCOPES` steht.
   - Fehlt die Scope, frag mich, bevor du sie hinzufügst (Zustimmungsrunde). Baue bis dahin die Erkennung als Erweiterung des Drift-Sweeps (`translatableResources(resourceType: METAOBJECT)`).
4. **Menüs (`LINK`) und Theme-Inhalte per Drift-Sweep.**
   - Der flache LINK-Sweep ist gemessen, siehe CLAUDE.md zu Menüs.
   - Theme-Ressourcen: `ONLINE_STORE_THEME_JSON_TEMPLATE`, `ONLINE_STORE_THEME_SECTION_GROUP`, `ONLINE_STORE_THEME_SETTINGS_*`, `ONLINE_STORE_THEME_LOCALE_CONTENT`, nur das veröffentlichte Theme.
   - Die Reparatur läuft über die bestehenden Theme- und Menü-Reparaturen.
   - Die Kostenbremse pro Abfrage gilt wie beim bestehenden Sweep.
5. **Filter (`FILTER`) und Shop-Metadaten (`SHOP`).**
   - Prüfen, ob eine automatische Übersetzung hier sinnvoll und sicher ist; die App bearbeitet den Originaltext dort nicht.
   - Falls ja: Sweep plus Füllen. Falls nein: begründet in KNOWN_ISSUES unter "Entschieden: bleibt so" vorschlagen und mich am Ende fragen.
6. **`translatable_content/update`** (nur `unstable`).
   - Nicht abonnieren, solange es nicht stabil ist.
   - Einen Test unter `SHOPIFY_SCHEMA_CHECK=1` anlegen, der meldet, sobald das Thema in der gepinnten Version erscheint (Muster: `collection-sources-schema.live.test.ts`).

Pakete in Paket 7, die eine neue Scope oder einen neuen Webhook in den TOMLs brauchen, gehen gesammelt in EINE Zustimmungsrunde (CLAUDE.md). Frag mich einmal mit der vollständigen Liste.

---

## Abgabe

1. PR gegen `develop`, nicht gemergt.
2. Am Ende eine Zusammenfassung an mich:
   - pro Paket: erledigt / teilweise / nicht
   - Testabdeckung
   - was ich auf dem Shop messen muss (M-a, M-b) und wie (Settings → Probes → Translation, welcher Knopf)
   - die Liste aller offenen Befunde mit Schwere und Kostenschätzung
3. Den Bericht `docs/reviews/AUTO_TRANSLATION_GAPS.md` nicht umschreiben. Ergänze am Ende einen Abschnitt "Stand nach Umsetzung", der pro Befund sagt, was daraus geworden ist.
