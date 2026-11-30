# Lücken der automatischen Übersetzung

Stand: 2026-11-29, Branch `develop` (2ace1aa8). Reine Code-Analyse: Es wurde nichts geändert und nichts gegen einen Shop gemessen.

Die Webhook-Themen und die übersetzbaren Ressourcentypen wurden direkt an Shopifys öffentlichem Schema abgefragt (`admin-graphql-direct-proxy`, Versionen 2026-07, 2026-10, 2027-01 und unstable).

Annahme: Max-Plan, `autoTranslateExternalChanges` an, Sprachen de (primär), en, fr, it, es.

"Aussen" heisst Shopify-Admin, eine andere App oder ein Skript über die Admin-API. Für ContentPilot sehen alle drei gleich aus: Es kommt höchstens dasselbe Webhook an. Deshalb gibt es in der Tabelle eine Spalte für die App und eine gemeinsame Spalte für Admin und API.

Die Zeilennummern stammen aus Code-Durchsicht. Mit ✔ markierte Belege habe ich selbst nachgelesen.

---

## 1. Die Ausgangsvermutungen, geprüft

| Aussage | Ergebnis |
|---|---|
| Alt-Texte laufen an allen Webhooks und Abgleichen vorbei | **Stimmt im Ergebnis, im Detail nicht ganz.** `products/update` → `syncProduct` liest die Alt-Übersetzungen der Produktbilder bei jedem Lauf mit (`product-sync.service.ts:1296-1310` ✔). Abgefragt werden aber nur `key value`, ohne `digest` oder `outdated`. Der Abgleich danach bekommt nur die Felder des Produkts selbst (`product-sync.service.ts:1233-1250` ✔). Eine Änderung wird also gelesen, aber nie als Änderung erkannt. |
| Der tägliche Abgleich prüft nur PAGE, ARTICLE, BLOG, SHOP_POLICY | **Stimmt** (`translation-drift-scan.server.ts:69-74` ✔). Themes und Menüs sind laut Kommentar bewusst ausgenommen (`:62-67` ✔). |
| Produkte und Kollektionen laufen über ihre Webhooks | **Stimmt, aber nur für die eigenen Felder.** Gemeint sind Titel, Beschreibung, SEO, Handle und Produkttyp (`MANAGED_TRANSLATION_KEYS`, `stale-translations.shared.ts:199-208` ✔). Optionen, Optionswerte, Metafelder und Bild-Alt-Texte desselben Produkts werden nur in den Cache übernommen, nie verglichen. |

Neu und wichtig für Frage 2:

- **Kein Webhook für Dateien oder Medien.** Es gibt kein `files/update` oder Ähnliches, weder in 2026-07 noch in 2026-10 noch in 2027-01 (✔ per Schema-Abfrage).
- **Neue Webhooks im `unstable`-Kanal.** Dort gibt es `translatable_content/create` und `translatable_content/update`. Shopify beschreibt sie so: "A webhook per updated translatable field in the resource will be triggered." Sie brauchen den Scope `read_translations`. In einer stabilen Version sind sie noch nicht.
- **Webhooks, die es gibt, aber die App nicht abonniert:** `metaobjects/update` und `shop/update`. `themes/update` gibt es auch, laut Shopify "Does not occur when theme files are updated" – für Inhalte also nutzlos.
- **Was die App abonniert** (`shopify.app.prod.toml:28-46` ✔):
  - die drei Datenschutz-Webhooks
  - `app/uninstalled`
  - `products/*`
  - `collections/*`
  - `app_subscriptions/update`

---

## 2. Übersicht: Ressourcentyp × Änderungsquelle

Abkürzungen:
- **Neu übersetzt:** Bestehende Übersetzungen werden aufgefrischt, leere Sprachen gefüllt.
- **Nur Füllen:** Nur Sprachen ohne Übersetzung bekommen eine; bestehende bleiben veraltet.
- **Cache:** Der lokale Spiegel wird aktualisiert, sonst passiert nichts.

| Ressourcentyp / Felder | Quelle | Erkannt? | Übersetzt? | Mechanismus | Beleg |
|---|---|---|---|---|---|
| **Produkt**: Titel, body_html, meta_*, product_type | App | ja | ja, neu übersetzt | `reconcileAfterPrimarySave` beim Speichern | `product/update.actions.ts:1630-1672` |
| | Admin/API | ja | ja, neu übersetzt | `products/update` → `syncProduct` → `reconcileStaleTranslations`; ausserdem Webhook-Retry und Nachhol-Abgleich | `webhooks.products.tsx:193-195` ✔, `product-sync.service.ts:1233` ✔, `webhook-reconcile.service.ts:127` |
| **Produkt**: Handle | App / Admin/API | ja | nur mit `autoTranslateHandles` und möglicher Weiterleitung, sonst bleibt der alte Handle | wie oben | `stale-translations.shared.ts:603-614` |
| **Produktoptionen, Optionswerte** | App | ja | ja (als Werte) | Speichern der Sub-Ressourcen | `sub-resources.action.ts:2203-2240` |
| | Admin/API | **nein** | **nein** | Webhook-Sync liest die Übersetzungen ohne Digest und schreibt nur den Cache | `product-sync.service.ts:1379-1419` |
| **Produkt-Metafelder** | App | ja | ja, nur einzeilige Texte | Speichern der Sub-Ressourcen | `sub-resources.action.ts:2184-2198` |
| | Admin/API | **nein** | **nein** | wie Optionen; ob Shopify bei einer reinen Metafeld-Änderung überhaupt `products/update` schickt, ist unklar | `product-sync.service.ts:1388-1390` |
| **Varianten** | – | – | – | Shopify hat keinen übersetzbaren Variantentyp (`TranslatableResourceType` ohne Variante ✔) | `bulk-editor/load.server.ts:133` |
| **Varianten-Metafelder** | App / Admin/API | nein | nein | nicht implementiert; der Sync liest nur `product.metafields` | `product-sync.service.ts:327` |
| **Metaobjekte** (z.B. Label von `shopify--color-pattern`) | App | ja | ja | `reconcileAfterPrimarySave` mit `metaobjectTranslationMirror` | `metaobject-update.action.ts:411-467` |
| | Admin/API | **nein** | **nein** | Webhook `metaobjects/update` gibt es, ist aber nicht abonniert; Hintergrund-Sync nur Cache | `background-sync.service.ts:3061-3068` |
| **Kollektion**: eigene Felder | App | ja | ja | `updateContent` → Repair | `shopify-content.service.ts:1907-1910, 2134-2165` |
| | Admin/API | ja | ja, neu übersetzt | `collections/update` → `syncCollection` | `webhooks.collections.tsx:117-119` |
| **Kollektions-/Artikelbild-Alt** (`image_alt_text`) | App | ja | ja | Featured-Alt-Repair | `shopify-content.service.ts:2030-2121` |
| | Admin/API | **nein** | **nein** | wird gelesen, aber vom Abgleich ausgenommen (`ownTranslations`) | `content-sync.service.ts:191, 251, 349, 406` ✔ |
| **Seite** | App | ja | ja | `updateContent` → Repair | `shopify-content.service.ts:2134` |
| | Admin/API | ja, nach bis zu 24 h, **aber geschwächt** (siehe F-A) | Füllen sicher, Auffrischen nur, wenn der Hintergrund-Sync nicht vorher lief | nächtlicher Drift-Sweep; Neu laden von Hand | `translation-drift-scan.server.ts:70` ✔ |
| **Artikel** | App | ja | ja | wie Seite | – |
| | Admin/API | ja, nach bis zu 24 h, geschwächt | wie Seite | Drift-Sweep | `translation-drift-scan.server.ts:71` ✔ |
| **Blog** | App | ja | ja (Handle nie) | wie Seite | – |
| | Admin/API | ja, nach bis zu 24 h | ja; ob der Hintergrund-Sync Blogs überschreibt, ist unklar | Drift-Sweep, `syncSingleBlog` | `translation-drift-scan.server.ts:72` ✔ |
| **Richtlinien** | App | ja | ja | `content-update.action.ts:547` | – |
| | Admin/API | ja, nach bis zu 24 h, geschwächt | wie Seite | Drift-Sweep | `translation-drift-scan.server.ts:73` ✔, `background-sync.service.ts:806` |
| **Menüs / Links** (Titel) | App | ja | ja (Umbenennen); beim Verschieben werden Übersetzungen wiederhergestellt | Menü-Speichern | `menu-tree.server.ts:445-504` |
| | Admin/API | **nein** | **nein** | kein Webhook, kein Sweep; Hintergrund-Sync nur Cache | `content-sync.service.ts:1018` |
| **Theme-JSON-Vorlagen** (z.B. `product.vase.json`), Section Groups, Settings, **Theme-Sprachdateien** | App | ja | ja | `retranslateTheme` beim Speichern | `templates-update.action.ts:1301-1310, 1608-1665` |
| | Admin/API (Theme-Editor, Code-Editor, Theme-Upload) | **nein** | **nein** | kein brauchbarer Webhook; der Hintergrund-Sync spiegelt Shopifys `outdated`-Flag, aber nichts reagiert darauf | `background-sync.service.ts:1394-1400` |
| **App-Embeds** (`ONLINE_STORE_THEME_APP_EMBED`) | wie Theme | | | | `background-sync.service.ts:1525` |
| **Produktbild-Alt** (MediaImage am Produkt) | App | ja | ja, mit Lücken (Abschnitt 3) | `repairChangedProductAlts` | `product-alt-repair.server.ts:80-151` ✔ |
| | Admin/API | **nein** | **nein** | `products/update` kommt vielleicht; Alt-Übersetzungen werden ohne Digest gelesen und nicht verglichen. **Unklar:** ob `fileUpdate` auf ein Produktbild überhaupt `products/update` auslöst – messen | `product-sync.service.ts:1296-1310` ✔ |
| **Bibliotheksbild-Alt** (Datei, auch Variantengalerie) | App | ja | **nein**, nur Löschen (ausser im Bulk-Editor) | `purgeLibraryAltTranslationsAfterWrite` | `library-alt-repair.server.ts:1-13, 144` |
| | Admin/API | **nein** | **nein** | kein Webhook, kein Sweep | – |
| **Filter** (`FILTER`) | App | – | – | Originaltext nicht in der App bearbeitbar | `templates-update.action.ts:520-545` |
| | Admin/API | nein | nein | nur Cache | `background-sync.service.ts:2673-2676` |
| **Shop-Metadaten** (`SHOP`) | App | – | – | nicht bearbeitbar | wie Filter |
| | Admin/API | nein | nein | nur Cache; `shop/update` gibt es, ist aber nicht abonniert | `background-sync.service.ts:2673-2676` |
| E-Mail-Vorlagen, Zahlungsarten, Lieferscheine, Liefermethoden, Abo-Pläne, Cookie-Banner | App | – | – | nicht bearbeitbar | `background-sync.service.ts:2657-2810` |
| | Admin/API | nein | nein | nur Cache | – |

---

## 3. Fehler zu Frage 1: Alt-Texte, die in der App geändert werden

Jeder Weg in der App, der einen deutschen Alt-Text schreibt, ruft eine Reparatur auf. Zuverlässig ist sie aber nur, wenn alles klappt. Fällt etwas aus, bleibt die alte Übersetzung meist still stehen.

### Hoch

**H1. Bilder aus der Dateibibliothek und Bilder nur in Variantengalerien werden nie neu übersetzt.** Das gilt ausserhalb des Bulk-Editors.
- `library-alt-repair.server.ts` löscht nur und ruft keine Neuübersetzung auf (Kopf `:1-13`; ✔ grep: kein `reconcileAfterPrimarySave`). Ob gelöscht wird, entscheidet die gespeicherte Lösch-Einstellung (`:144`).
- Mit automatischer Übersetzung an gibt es zwei Ausgänge:
  - Lösch-Einstellung an: Die Übersetzungen sind weg und kommen nie wieder. Die Sprachen bleiben leer.
  - Lösch-Einstellung aus: Die alte Übersetzung bleibt für immer live. In den Einstellungen ist dieser Schalter grau und mit "nicht nötig" beschriftet (`AIInstructionsTabs.tsx:734-749`). Der Händler kann den Zustand also nicht einmal sehen.
- Betroffene Wege:
  - Bildmanager: `alt-text.action.ts:140, 198`
  - SKU-Generator: `:900, 964`
  - Vorlagen anwenden: `api.apply-alt-text-templates.tsx:232-238, 377-386`
- Der Bulk-Editor übersetzt dieselben Dateien dagegen neu (`retranslate.server.ts:466-479`). Gleiche Änderung, zwei Ergebnisse.
- Variantengalerien: Eine Bibliotheksdatei in einer Variantengalerie bekommt `usageKind "unknown"` (`media-library/usage.server.ts:21-48`). Sie landet deshalb auf diesem reinen Löschweg.

**H2. Ein fehlgeschlagener Alt-Übersetzungslauf wird nie wiederholt, und manche Fehler lassen die alte Übersetzung stehen.**
- Die Wiederholungsliste nimmt nichts mit eigenem Spiegel oder Werte-Prompt an (`stale-translation-sync.server.ts:3411-3420` ✔). Alle Alt-Reparaturen haben beides, also wird keine je wiederholt.
- Was bei welchem Fehler passiert:
  - **Lauf startet gar nicht** (kein KI-Schlüssel, Fehler im KI-Stack): Das Ersatz-Löschen ist ausgeschlossen (`:3317-3324` ✔). Die alte Übersetzung bleibt live.
  - **Lauf wirft eine Ausnahme** (`:3355-3363`): Kein Löschen, keine Wiederholung.
  - **Managed-KI verweigert** (`:3092-3110`): Nichts wird gelöscht, nichts vorgemerkt.
- Da Alt-Texte weder Webhook noch Sweep haben, schaut nie wieder jemand hin.
- Das trifft alle Wege: Produkt-Editor, Bildmanager, Bulk-Editor, Featured-Alt.

**H3. Produkt-Editor: Der Alt-Text ist schon geschrieben, aber ein abgelehntes `productUpdate` überspringt die Reparatur.**
- Die Alt-Texte werden zuerst geschrieben (`update.actions.ts:253-257` ✔), danach `updatePrimaryProduct` (`:272` ✔).
- Dort kehren Schema-Fehler, eine leere Antwort, `userErrors` und ein fehlendes Echo vorzeitig zurück (`:1229-1267` ✔). Das geschieht vor der Alt-Reparatur (`:1681-1716`).
- Ergebnis: Shopify hat den neuen deutschen Alt-Text, die Übersetzungen bleiben alt.
- Typischer Auslöser: ein Fehler in einem anderen Feld, etwa ein ungültiger Handle.

### Mittel

**M1. Ein zweites Speichern bricht den Alt-Lauf des ersten ab.**
- Der Produkt-Editor nutzt die produktweite Sperre `altTextLockId` (`product-alt-repair.server.ts:134`). Dieselbe Sperre nutzen Bulk-Gruppen und SKU- bzw. Vorlagen-Gruppen.
- Speichern 2 setzt die Sperre. Lauf 1 hört bei der nächsten Sprache auf (`stale-translation-sync.server.ts:4166-4172`).
- Die restlichen Bilder und Sprachen von Speichern 1 landen in keiner Liste (verstärkt durch H2).

**M2. Kann der Text nach dem Schreiben nicht gelesen werden, oder wirft die Reparatur, bleibt die Übersetzung veraltet.**
- Der Aufrufer hat sein eigenes Löschen schon abgestellt.
- Die Reparatur überspringt die Ressource (`stale-translation-sync.server.ts:2284-2287`) oder fängt den Fehler still ab (`:2544-2552`, `product-alt-repair.server.ts:159-166`).

**M3. Liest Shopify den neuen Text verzögert zurück, kann die neue Übersetzung ausfallen.**
- Nach rund 4 Sekunden Wiederholung gilt eine Abweichung als "abgelehnt" (`stale-translation-sync.server.ts:2003, 2297-2323`).
- War der Alt-Text vorher leer, gibt es nichts zu löschen. Die neue Übersetzung entsteht dann nie.
- Bulk-Editor und Featured-Alt übergeben kein `expectedValue` (`retranslate.server.ts:102-109`, `shopify-content.service.ts:2108`).
- **Unklar:** wie schnell `translatableResource` einen `fileUpdate` oder `productUpdateMedia` tatsächlich widerspiegelt. Messen.

**M4. Schlägt das Lesen der Shop-Sprachen fehl, wird weder gelöscht noch übersetzt.**
- `fetchShopLocales` wirft (`sync-utils.ts:32-35`). Die Aufrufer fangen den Fehler ab und machen nichts:
  - `product-alt-repair.server.ts:388-396`
  - `library-alt-repair.server.ts:236-241`
  - `update.actions.ts:1420-1427`
  - `shopify-content.service.ts:1896-1901`
- Ein vorübergehender API-Fehler genügt also, und die Übersetzung bleibt dauerhaft veraltet.

**M5. Ein Bild, das der lokale Cache nicht kennt, bekommt keine Reparatur.**
- Der Vorher-Wert kommt nur aus dem `ProductImage`-Cache. Fehlt die Zeile, wird das Bild übersprungen (`product-alt-repair.server.ts:297-309, 343-344`).
- Produkt-Editor: Er nimmt `mediaId` aus Shopify, wenn der Cache sie nicht hat (`update.actions.ts:369-373`). Die Reparatur liest sie aber aus der DB (`:1694`). Ohne `mediaId` werden nur lokale Zeilen gelöscht (`product-alt-repair.server.ts:106-113`), die Übersetzungen bei Shopify bleiben stehen.
- **Unklar:** ob tiefere Pläne ohne Bild-Cache (`plans.ts:186`) davon stärker betroffen sind.

**M6. Der Bulk-Editor löscht nur Sprachen, die einen lokalen Spiegel haben.**
- Belege: `apply.server.ts:862-884, 2578-2593`.
- Eine im Shopify-Admin oder von einer anderen App geschriebene Übersetzung bleibt stehen. Das gilt bei automatischer Übersetzung aus oder wenn der Deckel erreicht ist.
- Die Einzelwege löschen dagegen in allen Sprachen.

**M7. Der Deckel von 25 Reparaturgruppen pro Bulk-Speichern** (`retranslate.server.ts:91`).
- Darüber entscheidet die gespeicherte Lösch-Einstellung: gelöscht ohne Neuübersetzung, oder veraltet.
- Die Meldung wird angezeigt (`apply.server.ts:4875-4884`). Gilt auch für die SEO-Massenkorrektur.

**M8. "Übernehmen & übersetzen" schreibt den deutschen Alt-Text ohne Reparatur.**
- Belege: `useEditorAltText.ts:1124-1149, 1218-1227`.
- Übersetzt werden nur die `enabledLanguages`. Alte Übersetzungen bleiben in drei Fällen:
  - Sprachen, deren Übersetzung fehlgeschlagen ist (`alt-text.action.ts:785-787`)
  - Markt-Überschreibungen
  - Sprachen, die nicht in `enabledLanguages` stehen
- **Unklar:** ob `enabledLanguages` auch unveröffentlichte Sprachen enthält.

**M9. Bulk-Editor: Scheitert die Cache-Aktualisierung nach einem erfolgreichen Shopify-Write, fällt auch die Invalidierung weg.**
- Belege: `apply.server.ts:1879-1892, 2022-2028, 2056-2072`.
- Laut Kommentar ist das ein erwarteter Fall: Der Produkt-Sync legt die Zeilen gerade neu an.

### Niedrig

- **L1.** Vorlagen anwenden: Ein Fehler mitten in der Schleife überspringt die Reparatur der bereits geschriebenen Alt-Texte (`api.apply-alt-text-templates.tsx:422-448`).
- **L2.** Bibliotheks-Erkennung uneinheitlich (`library-alt-repair.server.ts:44-46, 70` gegenüber `:106`). Eine Variantengalerie-Datei wechselt deshalb zwischen Produkt- und Bibliotheksweg.
- **L3.** Ein Bild unter mehreren Produkten: Die Neuübersetzung spiegelt nur unter einem Produkt. **Unklar:** ob `productImageAltMirror.write` alle Zeilen trifft.
- **L4.** `saveImageAltTextPrimary` prüft nur `userErrors`, nicht `errors` und nicht das Echo (`alt-text.action.ts:153-162`).
- **L5.** Markt-Überschreibungen bleiben veraltet in allen Fällen, in denen die Reparatur nicht läuft (H2, M2, M4).
- **Tests:** `tests/unit/alt-translation-write-sites.test.ts` prüft nur Schreibwege für **Fremdsprachen**. Es gibt keinen Test, der alle deutschen Schreibwege (`productUpdateMedia`, `fileUpdate`) aufzählt. Ein neuer Weg ohne Reparatur fiele nicht auf. Ungetestet sind:
  - H1 mit automatischer Übersetzung an
  - H2, H3, M1, M9
  - der deutsche Zweig von "Vorlagen anwenden"
  - der Produktzweig der SEO-Massenkorrektur

### Befund ausserhalb der Alt-Texte, aber schwerwiegend

**F-A. Der Hintergrund-Sync macht dem Drift-Sweep für Seiten, Artikel und Richtlinien die Beweise kaputt.**
- Solange der Händler in der App aktiv ist, ruft `BackgroundSyncService.syncAll()` etwa jede Minute `syncSinglePageInternal` auf, ohne Abgleich (`background-sync.service.ts:432` ✔). Dabei wird der `digest` jeder Übersetzungszeile auf den aktuellen deutschen Digest gesetzt (`:602-628` ✔). Richtlinien laufen ebenso (`:806`), Artikel vermutlich auch.
- Folge: Wird eine Seite im Admin geändert und läuft der Hintergrund-Sync vor dem nächtlichen Sweep, sieht der Sweep keine Bewegung mehr. Bestehende Übersetzungen bleiben veraltet. Nur leere Sprachen werden über `PrimaryDigestBaseline` noch gefüllt.
- Das Zusammenspiel ist im Code nirgends erwähnt. **Prüfen mit einem Test:** Seite im Admin ändern, `syncAll` laufen lassen, dann `scanTranslationDrift`. Erwartet wird eine Übergabe.

---

## 4. Frage 2: Alt-Texte, die von aussen geändert werden

### Was technisch möglich ist

| Weg | Machbar? | Bewertung |
|---|---|---|
| Webhook für Dateien/Medien | **nein** | Gibt es in keiner stabilen Version. |
| `translatable_content/update` (unstable) | später | Deckt alles ab (ein Ereignis pro geändertem Feld), braucht `read_translations`. Für Produktion erst nutzbar, wenn es in einer stabilen Version erscheint. Bei jeder neuen Version prüfen; es wäre die saubere Lösung für alle Lücken in Abschnitt 2. |
| `products/update` mit Alt-Digest-Vergleich | **ja**, für Produktbilder | Der Sync liest die Alt-Übersetzungen ohnehin pro Sprache über `translatableResourcesByIds` (`product-sync.service.ts:1296-1310`). `translatableContent { key value digest }` dazuzunehmen kostet keinen zusätzlichen Aufruf. **Unklar und zuerst zu messen:** ob `fileUpdate` auf ein Produktbild `products/update` auslöst. `productUpdateMedia` tut es laut Code-Kommentaren (`altTextModifiedAt`-Schutz). Messung: in einem Testshop per `fileUpdate` einen Produktbild-Alt ändern und `WebhookLog` prüfen. |
| Drift-Sweep auf `MEDIA_IMAGE` | **ja**, für alle Bilder inkl. Bibliothek | `MEDIA_IMAGE` ist ein gültiger `TranslatableResourceType` (✔ 2026-07). Erfasst auch Bilder, die keinem Produkt gehören. |

### Vorschlag

Zweistufig. Vorher H2 beheben, sonst gehen Fehler der neuen Läufe genauso still verloren.

**Stufe 1 – Produktbilder über `products/update`** (für den Fall Patis die eigentliche Lösung, falls die Messung positiv ist):

1. `product-sync.service.ts`, `fetchImageAltTranslations`: zusätzlich `translatableContent { key value digest }` pro MediaImage abfragen und den Digest von `alt` zurückgeben.
2. Basislinie: In `PrimaryDigestBaseline` je eine Zeile pro MediaImage-GID (`resourceType: "MediaImage"`, Map `{ alt: digest }`). Kein Schema-Umbau nötig, die Tabelle ist schon FK-frei und polymorph.
3. Neue Funktion, etwa `reconcileExternalAltChanges` in `product-alt-repair.server.ts`, aufgerufen in `syncProduct` direkt nach `reconcileStaleTranslations` und nur bei `reconcileTranslations: true`. Regeln:
   - **Kein gespeicherter Digest bedeutet nur schreiben, nichts übersetzen** (Regel eins der Primär-Basislinie). Der volle Produkt-Sync legt die Basislinien nur neu an (`seedPrimaryDigestBaselines`-Muster).
   - Bei verschobenem Digest wird `repairChangedProductAlts` aufgerufen, mit `lockId: mediaAltLockId`, als **reine Füllung**. Sprachen, die bei Shopify schon einen Wert haben, werden nicht angefasst (Existenzabfrage wie beim Brake der zweiten Einfahrt).
   - Ein Alt-Übersetzungsspiegel hat keine Digest-Spalte. Auffrischen bestehender Übersetzungen ginge nur, wenn Shopifys `outdated` mitgelesen wird. Empfehlung: `outdated` mitlesen und `outdated: true` als Beweis für Auffrischen nehmen, wie die erste Einfahrt.
   - Vor jeder Arbeit die Bremse: Tageslimit `autoTranslateDailyLimit`, Compare-and-swap auf der Basislinie, Abbruch bei `isTranslationRecentlySaved(altTextLockId | mediaAltLockId | altTextSyncShieldId)`.
   - Eigene Saves müssen den neuen Alt-Digest in die Basislinie schreiben, so wie `reconcileAfterPrimarySave` es für Inhalte tut. Sonst beweist das Echo-Webhook die eigene Änderung ein zweites Mal.
4. Tests nach dem Muster `stale-translation-sync.test.ts`: leere Basislinie bedeutet null Übersetzungen; verschobener Digest bedeutet Füllung nur leerer Sprachen; eigenes Speichern löst keinen zweiten Lauf aus.

**Stufe 2 – Drift-Sweep für `MEDIA_IMAGE`** (deckt Bibliotheksbilder ab und fängt verpasste Webhooks):

1. `translation-drift-scan.server.ts`: eigener Durchgang für `MEDIA_IMAGE`, nicht einfach in `SCANNED_TYPES` aufnehmen:
   - **Nur `translatableContent`** abfragen, ohne Sprach-Aliase. Die Kosten pro Knoten sind dann klein, Seitengrösse 250.
   - Bei rund 3000 Bildern sind das etwa 12 Seiten pro Nacht. `MAX_PAGES_PER_TYPE = 20` reicht dafür, für grössere Shops braucht es einen eigenen Wert und einen Cursor, der über Nächte weiterläuft.
   - Die Sprachübersetzungen nur für verschobene Bilder nachladen (`translatableResourcesByIds`, 250 IDs pro Abfrage).
2. Übergabe gruppiert: Produktbild (Cache-Zeile mit `mediaId`) → `repairChangedProductAlts` pro Produkt; Bibliotheksbild → braucht **neu** eine Neuübersetzung in `library-alt-repair.server.ts`, also dieselbe Lösung wie H1.
3. Deckel: Der heutige Deckel von 25 Übergaben pro Typ würde 2600 Bilder auf rund 100 Nächte verteilen. Besser pro Produkt gruppieren (eine Übergabe = alle Bilder eines Produkts) und den Deckel an das Tageslimit des Händlers koppeln.
4. Die Basislinie teilt sich Stufe 1 und Stufe 2 (gleiche Zeilen), damit nichts doppelt bewiesen wird.

### Risiken

- **Doppelte KI-Kosten.** Das ist der Fall Patis: Das Skript schreibt Deutsch und die Übersetzungen selbst. Die Füllung übersetzt nur Sprachen, die bei Shopify leer sind; wo das Skript schon übersetzt hat, passiert nichts. Wenn das Skript die Übersetzungen mit dem neuen Digest registriert, ist `outdated` dort `false`, also auch kein Auffrischen. Eine Lücke bleibt: Kommt das Webhook zwischen dem deutschen Write und den Übersetzungs-Writes, sind die Sprachen noch leer und es wird doppelt übersetzt. Abhilfe: die Prüfung "sind die Sprachen wirklich leer?" unmittelbar vor dem Registrieren wiederholen (der Repair prüft vor jedem Register ohnehin `isTranslationRecentlySaved`; ein zusätzlicher Existenz-Check pro Sprache kostet einen Aufruf).
- **Massenänderung.** 2600 Bilder auf einmal: Ohne Tageslimit würde alles in einer Nacht übersetzt. Standard ist "kein Limit" (`autoTranslateDailyLimit = null`). Für die erste Basislinie spielt das keine Rolle (Regel eins), für die nächste Massenänderung schon. Die Release-Notes sollten auf das Limit hinweisen.
- **Kollision mit eigenen Saves.** Der eigene Alt-Write löst `products/update` aus. Abgedeckt durch:
  - den 5-Minuten-Schutz `altTextModifiedAt` (`product-sync.service.ts:1924-1941`)
  - den Shield `altTextSyncShieldId` (`:186-187`, nur 30 s)
  - und, das ist neu nötig, das Mitführen des neuen Digests in die Basislinie
  
  Ohne Letzteres entsteht nach 30 s ein zweiter Lauf.
- **Sperren.** `mediaAltLockId` pro Bild verwenden, nicht `altTextLockId`, sonst bricht jede Webhook-Reparatur einen laufenden Editor-Lauf ab (M1).
- **API-Kosten.** Stufe 1: null zusätzliche Aufrufe. Stufe 2: etwa 12 Abfragen pro Nacht und Shop plus Nachladen. Gering.
- **Webhook-Verlust.** Ohne Stufe 2 bleibt eine Änderung unbemerkt, wenn das Webhook verloren geht oder `fileUpdate` keines auslöst.

### Aufwand (Schätzung)

| Teil | Stunden |
|---|---|
| Messung: löst `fileUpdate` `products/update` aus? Verzögerung beim Zurücklesen (M3) | 2–3 |
| H2: Alt-Läufe in die Wiederholungsliste oder wenigstens Ersatz-Löschen bei Startfehler | 8–12 |
| Stufe 1 (`products/update`, Basislinie, Füllung, Bremse, Tests) | 14–20 |
| H1: Neuübersetzung für Bibliotheksbilder (auch Voraussetzung für Stufe 2) | 6–10 |
| Stufe 2 (MEDIA_IMAGE-Sweep mit eigenem Paging, Gruppierung, Tests) | 16–24 |
| Review-Runden laut Arbeitsvereinbarung | 6–10 |
| **Summe** | **52–79** |

---

## 4b. Frage 4: Französische Seite zeigt den deutschen Alt-Text der Masszeichnung

**Beobachtung (2026-11-29):** Auf `/fr/products/stifthalter-tacta?variant=48928033079628` hat die Masszeichnung (`gid://shopify/MediaImage/73182620549452`) den deutschen Alt-Text „Masszeichnung Stifthalter Tacta“. Die französische Übersetzung ist bei Shopify registriert und nicht veraltet. Das Variantenbild daneben erscheint auf Französisch.

### Wie die Galerie den Alt-Text ausgibt

Das Embed `extensions/storefront/blocks/variant-gallery-embed.liquid` baut eine JSON-Insel. Das JavaScript `assets/variant-gallery-embed.js` setzt daraus `alt="…"` (`:507`, `:583`).

Jeder Eintrag läuft durch `snippets/cp-vg-item.liquid`, wo `alt | default: fb` gilt (`:57` ✔). Es gibt drei Fälle:

| Bild | Was als `alt` übergeben wird | Beleg |
|---|---|---|
| Galeriebilder aus `custom.variant_gallery` (`list.file_reference`) | `item.alt`, also der Alt-Text des Datei-Objekts aus dem Metafeld | Embed `:135-145`, `:191`, `:263`, `:269` ✔ |
| Hauptbild der Variante (`variant.featured_image`) | **gar kein Alt-Text**, nur `fb: variant.title`. Das Bild bekommt also immer den **Variantentitel** als Alt, nie seinen eigenen Alt-Text | Embed `:117`, `:244`, `:313` ✔ |
| Rückfall ohne Galerie-Metafeld (`product.media`) | `media.alt` | Embed `:322` ✔ |

Der ältere Block `blocks/variant-gallery.liquid` nimmt für alle Bilder `variant.title` bzw. `product.title` (`:48`, `:66`, `:112`, `:129`, `:148`, `:166` ✔). Er zeigt nie einen Alt-Text.

### Nachträglich geprüft am Shop (Owner, 2026-11-29)

- **Die Masszeichnung ist ein Produktmedium.** Sie steht in `product.media` und zugleich in `custom.variant_gallery` aller 12 Farbvarianten. Für diesen Fall reicht die Lösung über `product.media`.
- **`product.media` liefert den Alt-Text übersetzt.** `/fr/products/porte-crayons-tacta.js` gibt für Medium `73182620549452` „Dessin coté : Porte-stylos Tacta“ aus. Diese Ausgabe baut Shopify aus dem Liquid-Objekt `product.media`.
- **Die Galerie zeigt auf derselben Seite Deutsch.** „Masszeichnung Stifthalter Tacta“ steht im `<img>`, im Thumbnail und dreimal in der JSON-Insel. Die Ursache ist damit eingegrenzt auf die Quelle `item.alt` aus dem Metafeld. Im Liquid selbst ist sie nicht getestet.
- **IDs:** In `product.media` ist die ID `73182620549452` numerisch und entspricht der Metafeld-GID. Ob `item.id` im Liquid genau diese Zahl liefert, liess sich im HTML nicht ablesen. Das Theme setzt `data-media-id` abschnittsbezogen.
- **Widerspruch zum Code, offen:** Das Variantenbild daneben trägt „Porte-stylos Tacta en Candy“. Das sieht nach einem echten übersetzten Alt-Text aus und nicht nach dem blossen Variantentitel („Candy“), den das Embed laut Code übergibt (`fb: variant.title`, ohne `alt:`).
  - Möglich ist, dass dieses Bild vom Theme gerendert wird und nicht vom Embed, oder dass der Variantentitel anders lautet.
  - Die Diagnose in Paket 0 klärt das. Der Satz „sehr wahrscheinlich der Variantentitel“ unten ist deshalb **unklar**, nicht belegt.

### Antworten

- **Warum das Variantenbild französisch ist:** Sehr wahrscheinlich ist das gar nicht sein übersetzter Alt-Text, sondern der übersetzte **Variantentitel**. Den liefert Liquid lokalisiert. Das ist ein eigener Fehler: Das Hauptbild zeigt nie seinen Alt-Text, auf keiner Sprache.
  - **Prüfen:** Auf der Seite im DOM das `alt` des Hauptbilds mit dem Variantentitel vergleichen.
- **Liefert Liquid bei `file_reference`-Metafeldern den übersetzten Alt-Text?** Aus dem Code nicht entscheidbar. Die Beobachtung spricht dagegen: Die Übersetzung ist registriert und nicht veraltet, die Seite zeigt trotzdem Deutsch. Das Embed nimmt den Wert ungefiltert aus `item.alt`. Vermutlich löst Shopify ein Datei-Objekt aus einem Metafeld ohne Sprachkontext auf.
  - Das ist eine Beobachtung, keine Messung. **Prüfen** in einem unveröffentlichten Test-Theme auf `/fr/`:
    - `{{ (product.media | where: 'id', 73182620549452 | first).alt }}`
    - gegen `{% for f in variant.metafields.custom.variant_gallery.value %}{{ f.id }}={{ f.alt }} {% endfor %}`
    - Ist das erste französisch und das zweite deutsch, ist es bestätigt.
  - **Prüfen:** Ist die Masszeichnung ein Produktmedium, steht also in `product.media`? Davon hängt ab, welche Lösung greift.
- **Lösung für Produktmedien** (der gemeldete Fall, falls die Masszeichnung Produktmedium ist):
  - Für jedes Galeriebild das gleiche Medium in `product.media` suchen (gleiche numerische ID) und dessen `alt` nehmen. Dort ist er lokalisiert, wie der Rückfall-Pfad `:322` zeigt.
  - Erst wenn das Medium dort nicht steht, `item.alt` nehmen.
  - Liquid: `{%- assign cp_pm = product.media | where: 'id', item.id | first -%}` und `alt: cp_pm.alt | default: item.alt`.
  - Beim Hauptbild `alt: variant.featured_image.alt` übergeben, mit dem Variantentitel als Rückfall.
  - Kosten: ein `where` über `product.media` pro Galeriebild; wenige hundert Bytes Liquid. Budget prüfen (`npm run minify:blocks`, Grenze 100 KiB).
  - **Unklar:** ob `media.id` und `item.id` für dasselbe MediaImage in Liquid gleich sind. CLAUDE.md warnt nur, dass `product.images`- und `product.media`-IDs abweichen. Mit dem Test oben gleich mitprüfen.
- **Lösung für Bibliotheksdateien** (nicht in `product.media`): Liquid hat dafür keine lokalisierte Quelle. Drei Möglichkeiten, alle **unklar**, bis gemessen:
  1. Die App schreibt die übersetzten Alt-Texte als Übersetzung eines eigenen JSON-Metafelds, etwa `custom.cp_gallery_alts`. Liquid liefert übersetzte Metafeldwerte, falls Shopify JSON-Metafeld-Übersetzungen im Storefront auflöst – messen.
  2. Eine JSON-Insel mit allen Sprachen (`{ mediaId: { locale: alt } }`) in einem App-Metafeld, aus dem das Snippet über `request.locale.iso_code` wählt. Das bedeutet einen weiteren Spiegel, den jeder Alt-Schreibweg nachführen muss. Wartungsrisiko.
  3. Das Asset holt die Alt-Texte über die Storefront-API mit `@inContext(language:)`. Ob `MediaImage.alt` dort für Dateireferenzen lokalisiert ist, muss gemessen werden.
  
  Empfehlung: zuerst Möglichkeit 1 messen; sie braucht keinen zweiten Spiegel.
- **Folge für den Kunden:** Selbst die korrekt registrierten Übersetzungen der 2600 Bilder erscheinen in der Variantengalerie nicht, solange das Embed `item.alt` nimmt. Das ist für ihn sichtbarer als jede Lücke in der automatischen Übersetzung.

---

## 5. Empfehlung: Reihenfolge

0. **Galerie-Alt-Texte im Storefront (§4b).** Kundensichtbar, klein und unabhängig von allem anderen. Erst die Messung im Test-Theme, dann die `product.media`-Suche und der Alt-Text des Hauptbilds.

1. **H2 und H3.** Sie treffen jeden Alt-Text, auch die in der App geänderten, und jede neue Erkennung würde auf denselben stillen Verlust laufen.
2. **F-A prüfen und beheben.** Der Hintergrund-Sync entwertet womöglich den bestehenden Sweep für Seiten, Artikel und Richtlinien. Erst den Test schreiben, dann beheben: entweder den Abgleich vor dem Überschreiben der Digests laufen lassen, oder im Hintergrund-Sync die Digests nicht anfassen.
3. **Messung und Stufe 1.** Externe Produktbild-Alt-Texte über `products/update`, mit Basislinie und Füllung.
4. **H1, danach Stufe 2.** Bibliotheksbilder neu übersetzen, dann `MEDIA_IMAGE`-Sweep.
5. **Optionen, Optionswerte und Produkt-Metafelder über `products/update`.** Gleiches Muster wie Stufe 1: Digest beim Lesen der Sub-Ressourcen mitnehmen (`product-sync.service.ts:1404-1419`).
6. **Metaobjekte über den Webhook `metaobjects/update`.** Er existiert in 2026-07. **Unklar:** ob `read_metaobjects` in den Scopes steht; sonst ist eine neue Zustimmungsrunde nötig.
7. **Theme-Inhalte und Menüs per Sweep.** Die Kommentare nennen sie schon als nächste Kandidaten.
8. **`translatable_content/update` beobachten.** Sobald das Webhook stabil ist, ersetzt es die meisten Sonderwege.

---

## Stand nach Umsetzung (2026-11-30, Branch `claude/auto-translation-gaps`)

Jedes Paket wurde von einem Sonnet-Agenten umgesetzt und von unabhängigen Opus-Agenten geprüft, bis kein kritischer Befund mehr übrig war. Danach folgte ein Gesamtreview in drei Teilen. Details stehen in `CLAUDE.md` (Invarianten) und in `docs/reference/KNOWN_ISSUES.md` (Reste).

| Befund | Ergebnis |
|---|---|
| §4b Galerie zeigt deutsche Alt-Texte | **Behoben (nicht am Shop gemessen).** Auf Fremdsprachen-Seiten nimmt die Variantengalerie den Alt-Text des gleichen Mediums aus `product.media`. Das Hauptbild bekommt seinen eigenen Alt-Text. Ohne Treffer bleibt der bisherige Text, nie ein leerer. Eine Diagnose im App-Embed (Schalter „Alt text diagnosis“, standardmässig aus) zeigt die IDs und die Alt-Texte. Sie kann auch prüfen, ob ein übersetztes JSON-Metafeld im Storefront ankommt. Mitbehoben: Die im Bildmanager gewählte Reihenfolge der Galerie wurde im Storefront nie angewendet. Für Bibliotheksdateien, die nicht in `product.media` liegen, braucht es eine Entscheidung des Owners. |
| H1 Bibliotheksbilder nur gelöscht | **Behoben.** Mit automatischer Übersetzung übersetzt die App sie neu, über dieselbe Reparatur wie der Bulk-Editor. |
| H2 Alt-Läufe nie wiederholt | **Behoben.** Was nicht geliefert wird, kommt auf die Retry-Liste. Das gilt für Produktbild, Bibliotheksdatei und Featured-Alt. Fehlschläge bei Optionen, Metaobjekten, Theme und Menüs melden sich als Task, oder der Claim wird zurückgenommen. |
| H3 Produkt-Editor überspringt die Reparatur | **Behoben.** Die Reparatur läuft für jeden bestätigten Alt-Text, auch wenn das Produkt-Update scheitert. |
| M1 Zweites Speichern bricht den ersten Lauf ab | **Behoben.** Es gibt jetzt eine Sperre pro Medium. |
| M2 Rücklesen scheitert oder die Reparatur wirft | **Behoben.** Die Arbeit kommt auf die Retry-Liste oder erzeugt einen sichtbaren Task. |
| M3 Verzögertes Zurücklesen | **Teilweise.** `expectedValue` wird überall übergeben, und ein abgelehnter Eintrag kommt auf die Retry-Liste. Die Wartezeit von rund 4 s bleibt unverändert, denn M-b ist nicht gemessen. |
| M4 Shop-Sprachen nicht lesbar | **Behoben.** Die Sprachen werden zweimal gelesen, danach geht die Arbeit mit allen Sprachen auf die Retry-Liste. Rest: Sub-Ressourcen- und Theme-Speichern lesen weiterhin nur einmal. |
| M5 Bild ohne Cache-Zeile | **Behoben** im Produkt-Editor. Bei Bildmanager, SKU-Generator und Vorlagen bleibt ein Rest. |
| M6 Bulk löscht nur Sprachen mit Spiegel | **Behoben.** Gelöscht wird jetzt in allen Fremdsprachen, mit Echo und Auswertung der Fehler. |
| M7 Deckel 25 Gruppen | **Unverändert.** Das ist bewusst so, die Meldung bleibt. |
| M8 „Übernehmen & übersetzen“ | **Weitgehend behoben.** Die übrigen Sprachen und Markt-Overrides werden bereinigt, aber nur, wenn der neue Alt-Text bei Shopify bestätigt ist. Reste stehen in KNOWN_ISSUES. |
| M9 Bulk-Invalidierung hing am Cache | **Behoben.** |
| L1 Vorlagen-Fehler mitten in der Schleife | **Behoben.** |
| L2 Bibliotheks-Erkennung uneinheitlich | **Behoben, mit umgekehrter Regel.** Jede Verwendung ausser „product“ gilt als Bibliothek. Der Owner muss das bestätigen. |
| L3 Bild unter mehreren Produkten | **Behoben.** |
| L4 Echo fehlt beim Bildmanager-Speichern | **Behoben.** |
| L5 Markt-Overrides | **Verbessert.** Sie werden nur gelöscht, wo Shopify sie als veraltet meldet, und nie in einem Markt, dessen Lesung fehlschlug. |
| F-A Hintergrund-Sync verbraucht die Beweise | **Behoben.** Bewiesene Änderungen werden gehalten. Der Sweep verteilt Wiederholungen nur in der Reihenfolge und versteckt keine. |
| §4 Stufe 1: externe Produktbild-Alts über `products/update` | **Umgesetzt (M-a nicht gemessen).** Es gibt eine Basislinie pro Bild. Die Funktion füllt nur leere Sprachen und frischt nur auf, was Shopify als veraltet meldet. Sie löscht nie. Es gelten Bremse und Tageslimit, unmittelbar vor dem Schreiben wird noch einmal geprüft. |
| §4 Stufe 2: Drift-Sweep `MEDIA_IMAGE` | **Umgesetzt.** Er läuft nachts über alle Bilder. Der Cursor wird über mehrere Nächte fortgesetzt. Pro Nacht gilt ein Deckel aus dem Tageslimit, sonst 40 Einheiten. |
| §5.5 / Paket 7.1 Optionen, Optionswerte, Metafelder | **Umgesetzt** über `products/update`, nach demselben Muster und mit `neverPurge`. |
| Paket 7.2 Featured-Alt von aussen | **Umgesetzt.** Kollektionen laufen über den Webhook, Artikel nur beim Neuladen. |
| Paket 7.3 Metaobjekte | **Umgesetzt im Sweep.** Der Webhook `metaobjects/update` ist nicht eingetragen, das entscheidet der Owner. |
| Paket 7.4 Menüs, Theme | **Umgesetzt im Sweep.** Nur das Haupttheme wird geprüft. Bild-Einstellungen bleiben unberührt. Pro Übergabe gilt eine Obergrenze von 60 Keys. |
| Paket 7.5 Filter, Shop | **Umgesetzt.** Der Shopname wird nie angefasst. Abschaltbar über `TRANSLATION_DRIFT_VALUE_SURFACES_DISABLED`. |
| Paket 7.6 `translatable_content/update` | **Nicht abonniert.** Ein Live-Schema-Test (`SHOPIFY_SCHEMA_CHECK=1`) meldet, sobald es das Thema gibt. Der Schema-Proxy war aus der Sandbox nicht erreichbar. |
| Messung M-a / M-b | **Gebaut, nicht ausgeführt.** Settings → Probes → Translation, Karte „Alt write: webhook and translatable-resource timing“ (nur im Dev-Build). |

### Messungen vom 30.11.2026

Grundlage: [CP_MESSBERICHT_2026-11-30.md](CP_MESSBERICHT_2026-11-30.md). Was sich dadurch geändert hat:

| Punkt | Ergebnis |
|---|---|
| M-a / M-b | **Gemessen.** `fileUpdate` und `productUpdateMedia` (je 3/3) und ein reines `metafieldsSet` (2/2) lösen `products/update` aus (2,7 bis 4,0 s). Wert und neue Prüfsumme des Alt-Texts stehen bei der ersten Abfrage (0,3 bis 0,4 s). Die Rücklese-Sicherung (`deferLaggedReadBack`) bleibt, nur noch als Netz. |
| `MEDIA_IMAGE` | **Gemessen: ganze Bibliothek** (3854 von 3854, auch die 535 ohne Produkt). Eine Seite à 250 kostet 24 Punkte, nicht 752 (Schätzung `mediaSweepPageCost` auf 25 korrigiert, sie begrenzte nichts; Nachtgrenze von 20 Seiten bleibt, ein Shop mit 16 Seiten läuft in einer Nacht durch). Zwei von 3856 IDs sind keine Bilder und werden übersprungen (Test ergänzt). |
| Leerer Wert | **Annahme widerlegt.** Ein geleerter Text ist kein fehlender Eintrag, sondern `value: ""` mit der Prüfsumme des leeren Texts. Der zweite Beweis der Inhaltsflächen war schon wertbasiert; `holdProvenMoveDigests` schaute nur auf den fehlenden Schlüssel und ist nachgezogen. Neu (Entscheid des Besitzers): Wird ein Bild-Alt (Produktbild, Bibliotheksdatei, Featured-Alt), ein Optionsname, Optionswert oder einzeiliger Metafeldtext ausserhalb geleert, entfernt die App die Übersetzungen, wenn automatisches Übersetzen an ist oder das Löschen bei Änderung des Haupttexts eingeschaltet ist (`cleared-text-removal.server.ts`); sonst bleibt alles stehen. Ein leerer Text geht nie an die KI. |
| `translationsRemove` | **Lehnt nie ab** (unbekannter Schlüssel und Sprache «xx» ohne Fehler, `translations: null`). Der zweite Aufruf in `removeAcrossLocalesResilient` und seine Zählung in `estimateCalls` sind entfernt. |
| Wertflächen | Alle neun Typen antworten wie erwartet, jeder Eintrag hat eine Prüfsumme; `SHOP` hat keinen Shop-Namen; nur das veröffentlichte Theme wird geliefert; Kosten hängen an der Knotenzahl (Formel bleibt als vorsichtige Obergrenze). |
| Webhook `translatable_content` | Nur in `unstable`. Die Fehlermeldung des Live-Tests nennt jetzt eine abgelaufene API-Version als Ursache. |
| `productDelete` | Nimmt die Produktmedien aus der Bibliothek mit: beim echten Löschen halten Bibliothekseinträge mit Verwendung «Produkt» die Bild-Basislinie nicht mehr fest. |
| Unbeantwortet | Ob `translatableContent` für `ARTICLE_IMAGE`/`COLLECTION_IMAGE` pagebar ist (Typen existieren), und was die Storefront aus einem übersetzten JSON-Metafeld macht. |
