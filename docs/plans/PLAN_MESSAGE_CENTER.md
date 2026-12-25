# Nachrichtencenter: E-Mails, Spamfilter, Werbemails, Chatbot — Plan

**Status:** Entwurf 2026-12-25, wartet auf die Entscheidungen in §2. Nichts gebaut. Stand des Codes: `develop` `25a20907`.

**Aufbau:** Teil A (§1–§6) ist für den Owner, ohne Code. Teil B (§7–§15) ist für die Umsetzung.

**Belege:** Aussagen über unseren Code sind gegen `develop` geprüft. Aussagen über Shopify, Google, Microsoft und Railway stammen aus einer Websuche vom 2026-12-25 (Quellen in §15). Die Seiten selbst liessen sich aus der Arbeitsumgebung nicht öffnen, gelesen sind nur die Zusammenfassungen der Suche. Was davon ein Paket trägt, wird in Phase 0 gemessen (§12), bevor darauf gebaut wird.

---

# Teil A — für den Owner

## 1. Kurzfassung

ContentPilot bekommt einen neuen Haupttab **Nachrichten** mit vier Bereichen: **Posteingang**, **Chats**, **Werbemails** und **Wissen**. Alles, was für mehrsprachige Nachrichten nötig ist, haben wir zu einem guten Teil schon: Übersetzung, Glossar, Schreibstil, Produktdaten in allen Sprachen, Verschlüsselung und das Floating Widget.

An deinen vier Punkten ändern sich nach der Recherche drei Dinge:

| Dein Punkt | Befund | Folge im Plan |
|---|---|---|
| E-Mails, die «via Shopify laufen» | Shopify betreibt **keine Postfächer**. Shopify leitet nur weiter, und das Kontaktformular schickt eine Mail an die Absenderadresse des Shops. Für Shopify Inbox gibt es, soweit gefunden, keine Schnittstelle. | Wir binden das **echte Postfach** an (beim Hoster, bei Gmail usw.). Kontaktformular-Mails kommen dort ohnehin an und werden als solche erkannt. |
| Von Flow erstellte Werbemails mehrsprachig machen | Shopify verschickt Werbemails nur in der Sprache, in der sie geschrieben sind. Fremde Apps können diese Vorlagen, soweit gefunden, weder lesen noch ändern. | Wir ändern nicht Shopifys Mails, sondern liefern **eine eigene Aktion «Mehrsprachige E-Mail senden»**, die der Händler in Flow einsetzt. |
| Ersatz von Flow | Flow ist gratis (Basic bis Plus) und nimmt eigene Aktionen von Apps an. | **Flow nicht ersetzen.** Auslöser, Wartezeiten und Bedingungen bleiben bei Shopify, die Mail kommt von uns. |

Eine Warnung zum Chatbot: **Shopify Inbox hat inzwischen einen eigenen KI-Agenten, gratis**, mit Zugriff auf Katalog und Richtlinien. Ein Chatbot, der nur Produktfragen beantwortet, ist deshalb kein Verkaufsargument. Unser Vorteil muss sein: durchgehend übersetzte Produktdaten samt Glossar und Ton, ein gemeinsamer Posteingang mit den E-Mails, und der Händler liest und antwortet in **seiner** Sprache.

## 2. Was du entscheiden musst

| # | Frage | Empfehlung | Warum |
|---|---|---|---|
| E1 | Womit anfangen? **Entschieden am 2026-12-25.** | **E-Mail-Posteingang**, dann Spamfilter, dann Chatbot, dann Bestelldaten, zuletzt Werbemails | Mehrsprachige Mails sind dein stärkster Unterschied. Der Posteingang braucht keine neue Shopify-Berechtigung und keine Freigabe. Werbemails brauchen am meisten Neues. |
| E2 | Welche Postfächer zuerst? | **Jeder Hoster über IMAP/SMTP** (auch Gmail mit App-Passwort). Microsoft 365 danach. «Mit Google anmelden» erst bei Nachfrage. | Google verlangt für das Lesen von Mails eine jährliche Sicherheitsprüfung durch ein Labor, je nach Stufe etwa 500 bis 5400 USD. Microsoft 365 nimmt kein Passwort an und braucht eine eigene Anmeldung. |
| E3 | Flow ersetzen? | **Nein** | Siehe §1. |
| E4 | Wo sitzt der Chatbot? | **Eigenes Widget**, gleiche Standortauswahl wie der Sprachwähler, beide stapeln sich sauber in derselben Ecke | §5.4 |
| E5 | Darf die KI selbst senden? | **E-Mails nie ohne deinen Klick.** Der Chatbot antwortet selbst, weil er sonst keiner ist. | Eine falsche Mail lässt sich nicht zurückholen. |
| E6 | Wo liegen Kundennachrichten? | **Server in Europa, vor dem Start von Phase 1** | Unser Server steht heute in den USA (Railway `us-west2`). Für Kundenmails von Schweizer und EU-Shops ist das ein Verkaufs- und Datenschutzhindernis. Der Umzug ändert unsere festen IP-Adressen, auf die Shopify prüft. Deshalb gibt es dafür ein [Runbook](../operations/RAILWAY_REGION_MOVE_EU.md) mit Generalprobe. |
| E7 | Wie lange aufbewahren? | Mails 12 Monate, Spam 30 Tage, Chats 90 Tage, vom Händler kürzer stellbar | Die Originale bleiben im Postfach des Händlers. Wir löschen dort nie etwas. |
| E8 | In welchem Plan? | Posteingang ab **Basic** (1 Postfach), Spamfilter und Chatbot ab **Pro**, automatische Entwürfe, Bestelldaten und Werbemails in **Max** | Vorschlag, die Grenzen legen wir nach den ersten Messungen fest (§6). |

E1 ist entschieden. Ohne **E6** kann Phase 1 nicht beginnen. Die übrigen haben Zeit bis zu ihrer Phase.

## 3. Was in deiner Liste noch fehlte

**Würde ich fest einplanen:**

1. **Übergabe vom Chatbot an dich.** Weiss der Bot nicht weiter oder will der Besucher einen Menschen, landet das Gespräch im Posteingang. Ist der Besucher weg, geht die Antwort per E-Mail.
2. **Wissen.** Eine Sammlung von Fragen und Antworten (Lieferzeit, Pflege, Garantie), einmal in deiner Sprache geschrieben. Bot und Mail-Antworten nutzen dieselbe. Dazu die Liste **«Das konnte ich nicht beantworten»**: Du antwortest einmal, danach weiss es der Bot.
3. **Benachrichtigung ausserhalb der App.** Heute meldet sich ContentPilot nur, wenn es offen ist. Für Kundennachrichten reicht das nicht. Vorschlag: eine Sammelmail, wahlweise sofort, stündlich oder täglich.
4. **Bestellstatus.** «Wo ist mein Paket?» gehört zu den typischen Anfragen im Kundendienst. Braucht neue Shopify-Berechtigungen und eine Freigabe (§5.5).
5. **Kosten- und Missbrauchsschutz im Chat.** Jeder anonyme Besucher löst KI-Kosten aus. Grenzen pro Besucher, pro Tag und pro Monat sind Pflicht, nicht Kür.
6. **KI-Hinweis im Chat.** In der EU seit dem 2. August 2026 vorgeschrieben. Der Hinweis lässt sich nicht abschalten.
7. **Datenschutz.** Neu speichern wir echte Kundendaten. Löschung, Auskunft, Verschlüsselung, Auftragsverarbeitung und unsere Datenschutzseite müssen mitwachsen (§10).
8. **Anhänge.** Fotos von beschädigter Ware sind Alltag. Ansehen ja, bei uns speichern nein.
9. **Status und Übersicht.** Offen, wartet, erledigt, später erinnern, interne Notiz, Signatur pro Sprache.

**Lohnt sich, aber später:**

- Automatische **Entwürfe**: Zu jeder Kundenfrage liegt beim Öffnen schon ein Antwortvorschlag bereit. Gesendet wird nur von dir.
- **Produktkarten im Chat** mit «In den Warenkorb».
- **Newsletter-Anmeldung** im Chat, mit Bestätigungsmail.
- **Auswertung**: häufigste Fragen, unbeantwortete Fragen, Verkäufe nach einem Chat.
- **WhatsApp, Instagram, Facebook** im selben Posteingang. Die Datenbank wird dafür vorbereitet, gebaut wird nichts.

**Bewusst nicht:** Mails im Postfach löschen, Rabatte durch den Bot vergeben, Rückerstattungen auslösen, Shopify Inbox anbinden.

## 4. Punkt 1 und 2: Posteingang und Spamfilter

### 4.1 So fühlt es sich an

**Postfach verbinden** (Einstellungen → Nachrichten): Adresse und Passwort eintragen. Die App erkennt den Hoster, prüft Empfang und Versand und sagt klar, was nicht stimmt. Erst dann lässt sich speichern.

**Lesen:** Links die Liste, rechts das Gespräch. Ist die Mail fremdsprachig, steht sie sofort in **deiner App-Sprache** da, mit dem Vermerk «Übersetzt aus dem Französischen» und einem Umschalter auf das Original. Das gilt auch in einem Shop mit nur einer Sprache, denn die Sprache des Kunden hat nichts mit den Shop-Sprachen zu tun.

**Antworten:**

1. Du schreibst in ein Feld, **was** geantwortet werden soll: «Tut uns leid, Ersatz geht morgen raus, das kaputte Stück darf er behalten.»
2. Es erscheinen zwei Fassungen nebeneinander: links die Mail in der **Sprache des Kunden**, rechts **deine Sprache**.
3. Du änderst, was du willst: noch ein Prompt («kürzer, herzlicher»), rechts in deiner Sprache oder links direkt.
4. Du klickst **Senden**. Vorher geht nichts raus.

Spricht der Kunde deine Sprache, gibt es nur eine Fassung. Der Ablauf bleibt gleich.

**Die wichtigste Regel dabei:** Rechts steht nie der Text, aus dem übersetzt wurde, sondern eine **frische Rückübersetzung dessen, was wirklich gesendet wird**. Sonst würdest du deine eigene Absicht lesen statt der Mail. Ändert sich links etwas, gilt rechts als veraltet und wird vor dem Senden erneuert.

**Woher die KI ihr Wissen nimmt:** das bisherige Gespräch, deine Produkte in der Sprache des Kunden, Richtlinien (Versand, Rückgabe), Wissen, Glossar, Schreibstil, später die Bestellung. Fehlt eine Angabe, steht im Entwurf eine sichtbare Lücke wie **[Liefertermin ergänzen]**. Mit offener Lücke lässt sich nicht senden.

### 4.2 Spamfilter mit eigenem Prompt

Du legst **Kategorien** an, jede mit einer Beschreibung in deinen Worten. Vorbelegt sind:

| Kategorie | Beschreibung (änderbar) | Was passiert |
|---|---|---|
| Kundenfrage | Fragen zu Produkt, Bestellung, Lieferung, Rückgabe | oben im Posteingang, Benachrichtigung |
| Geschäftlich | Lieferanten, Rechnungen, Behörden | Posteingang |
| Angebote an uns | «Wir verbessern Ihr SEO», Agenturen, Influencer-Anfragen | eigener Ordner |
| Newsletter und Automatisches | Newsletter, Systemmeldungen | eigener Ordner |
| Spam und Betrug | Phishing, Fake-Mahnungen | Spam-Ordner, 30 Tage |

- **Erst Fakten, dann KI.** Wer schon bestellt hat oder wem du geantwortet hast, landet nie im Spam. Gesperrte Absender kosten keine KI. Nur der Rest geht an die KI.
- **Immer mit Begründung.** «Als Angebot eingestuft: Verkauft SEO-Dienste, kein Bezug zu einer Bestellung.»
- **Lernt aus Korrekturen.** Verschiebst du eine Mail, wird sie zum Beispiel für die nächsten.
- **Vor dem Speichern testen.** «Mit den letzten 50 Mails testen» zeigt, was der neue Prompt anders einsortiert.
- **Nichts geht verloren.** Der Filter löscht nie und verschiebt nichts im echten Postfach. Fällt die KI aus oder ist das Kontingent leer, bleibt die Mail unsortiert im Posteingang.

## 5. Punkt 3 und 4: Werbemails und Chatbot

### 5.1 Werbemails: drei Ausbaustufen

**Stufe 1, Vorlagen in allen Sprachen, Versand über Shopify.** Du gestaltest eine Mail im Editor aus Bausteinen: Titel, Text, Bild, Knopf, Produkte, Rabattcode. Die KI schreibt sie auf Wunsch und übersetzt sie in alle Shop-Sprachen. Produktbausteine holen sich den übersetzten Titel, das Bild der Sprache und den Link mit dem richtigen Sprachpfad von selbst. Danach übernimmst du die fertige Fassung pro Sprache in Shopify Messaging. Das kostet keine neue Infrastruktur, und Shopifys 10 000 Gratis-Mails pro Monat bleiben nutzbar. Der Nachteil ist Handarbeit: kopieren und pro Sprache eine Kundengruppe wählen.

**Stufe 2, eigene Aktion in Flow.** In Flow und in Shopifys Marketing-Automatisierungen erscheint «Mehrsprachige E-Mail senden (ContentPilot)». Du wählst die Vorlage, und **jeder Kunde bekommt sie automatisch in seiner Sprache**. Willkommensmail, abgebrochener Checkout und Rückgewinnung laufen damit ohne einen Ablauf pro Sprache. Hier versenden **wir**. Dafür braucht es einen Versanddienst, die Freischaltung der Absender-Domain beim Händler, Abmeldelink, Sperrliste und die Prüfung durch Shopify.

**Stufe 3, Newsletter an Kundengruppen**, direkt aus ContentPilot. Erst wenn Stufe 2 stabil läuft und Nachfrage da ist.

Mails gehen nur an Kunden mit gültiger Werbeeinwilligung in Shopify. Das prüft der Server, nicht nur die Oberfläche.

Bestellbestätigungen und andere Shop-Mails sind davon nicht betroffen. Die übersetzt ContentPilot heute schon unter **System**. Der neue Bereich verlinkt dorthin.

### 5.2 Chatbot: was er kann

- Produkte finden und vergleichen («Vase für hohe Blumen unter 50 Franken»), mit Produktkarten.
- Fragen zu Versand, Rückgabe und Pflege beantworten, aus Richtlinien, Seiten und Wissen.
- Zugeben, wenn er etwas nicht weiss, und dann übergeben.

**Preise und Verfügbarkeit** kommen immer frisch von Shopify, im Preis des Landes, das der Besucher gewählt hat. Unsere Datenbank dient zum **Finden**, nicht als Preisquelle, denn sie kann ein paar Minuten alt sein und kennt nur den Grundpreis. Der Preis steht auf der Produktkarte und wird nie von der KI formuliert.

### 5.3 Sprache im Chat

Es gilt die Sprache, die der Besucher im Shop **gewählt** hat: Begrüssung, Knöpfe und Antworten. Schreibt er erkennbar in einer anderen Sprache, bietet der Chat einen Wechsel mit einem Klick an.

Du siehst jeden Chat in **deiner** Sprache und kannst ihn übernehmen. Was du schreibst, kommt beim Besucher in seiner an.

### 5.4 Standort: eigenes Widget, gleiche Freiheiten

**Empfehlung: ein eigenes Widget, das sich mit dem Sprachwähler abspricht.**

| Variante | Dafür | Dagegen |
|---|---|---|
| Im Sprachwähler eingebaut | ein Element weniger | Der Sprachwähler verschwindet, sobald ein Shop nur eine Sprache und ein Land hat, der Chat wäre mit weg. Wer keinen Sprachwähler will, bekäme keinen Chat. |
| **Eigenes Widget (Empfehlung)** | einzeln ein- und ausschaltbar, eigenes Aussehen | Zwei Elemente in einer Ecke müssen sich abstimmen. Das bauen wir ein. |

- **Standorte wie beim Sprachwähler**, mehrere gleichzeitig: schwebend (Ecke wählbar), Kopfzeile, Fusszeile, eigene Stelle. Zusätzlich ein **Baustein für den Theme-Editor**, der den Chat fest auf einer Seite zeigt, etwa auf der Startseite, einer Landingpage oder der Kontaktseite.
- Alle Standorte öffnen **dasselbe** Gespräch.
- **In derselben Ecke** sitzt der Chat unten, der Sprachwähler rückt darüber.
- **Sichtbarkeit** wählbar: überall, nur Startseite, nur Produktseiten, oder einzelne Seiten ausgenommen.
- Beim Seitenaufbau lädt nur der Knopf. Alles Weitere kommt erst beim ersten Klick, damit der Shop schnell bleibt.

Einstellungen des Bots (Einstellungen → Nachrichten → Chatbot): Name und Bild, Begrüssung und Vorschlagsfragen pro Sprache, **eigene Instruktion**, Ton, Tabuthemen, Zeiten für die Übergabe, Kostengrenzen. Dazu ein **Probechat** in jeder Sprache, bevor er live geht.

### 5.5 Freigabe durch Shopify

Bestellstatus, Kundendaten in Flow und das Prüfen der Werbeeinwilligung brauchen neue Berechtigungen und Shopifys Freigabe für geschützte Kundendaten (Stufe 2: Name, Adresse, E-Mail). Jede neue Berechtigung zwingt alle installierten Händler zu einer neuen Zustimmung. Deshalb kommen **alle zusammen in einem einzigen Schritt** (Phase 4). Die Phasen 1 bis 3 kommen ohne aus. Den Antrag stellen wir früh, weil wir die Bearbeitungszeit bei Shopify nicht kennen.

## 6. Reihenfolge und Kosten

| Phase | Inhalt | Umfang | Braucht von dir |
|---|---|---|---|
| **0** | Messungen (§12), Entscheidungen | klein | E6, ein Testpostfach, die Messungen aus der [Anleitung](../operations/MESSAGE_CENTER_PHASE0.md) |
| **1** | Posteingang: verbinden, lesen, übersetzen, per Prompt antworten | gross | Serverumzug nach Europa |
| **2** | Spamfilter, Status, Benachrichtigungsmail | mittel | — |
| **3** | Wissen, Chatbot, Übergabe in den Posteingang | gross | Extension-Deploy, Test im echten Shop |
| **4** | Bestelldaten in Mail und Chat | mittel | neue Zustimmung aller Händler, Shopify-Freigabe ([Antrag im Entwurf](../app-store/PROTECTED_CUSTOMER_DATA_REQUEST.md)) |
| **5** | Werbemails Stufe 1, dann Stufe 2 | gross | Versanddienst wählen, Prüfung durch Shopify |
| **6** | Microsoft 365, Google-Anmeldung, automatische Entwürfe, Auswertung, Newsletter | nach Nachfrage | — |

Jede Phase ist einzeln auslieferbar und einzeln abschaltbar.

**KI-Kosten**, gerechnet mit den Listenpreisen in `ai-pricing.ts`. Die Textlängen sind angenommen, nicht gemessen:

| | gpt-6-luna (inklusive KI) | Claude Haiku 4.5 | Gemini 2.5 Flash |
|---|---|---|---|
| 100 Mails: sortieren, übersetzen, beantworten | 0.11 € | 1.11 € | 0.45 € |
| 1000 Mails nur sortieren | 0.15 € | 1.48 € | 0.52 € |
| 1000 Chats zu 5 Fragen | 3.43 € | 34.26 € | 11.94 € |
| 1 Werbemail in 7 Sprachen | unter 0.01 € | 0.04 € | 0.02 € |

Mails sind billig, **der Chat ist der Kostentreiber**. Das heutige KI-Budget der Pakete mit KI (1.50, 2.50 und 5.00 € pro Periode) wäre bei rund 730 Chats auf Pro leer, und dann ginge auch keine Übersetzung mehr. Der Chat braucht deshalb ein **eigenes Kontingent**, das den Rest nicht aufbrauchen kann.

---

# Teil B — für die Umsetzung

**Arbeitsweise** wie in [CLAUDE.md](../../CLAUDE.md) «Working agreement»: Sonnet setzt um, frische Opus-Agenten prüfen, bis kein kritischer Befund mehr offen ist. Typecheck, `lint:hooks`, Tests und Build sind grün, bevor etwas auf `develop` geht. Offene Befunde kommen nach [KNOWN_ISSUES.md](../reference/KNOWN_ISSUES.md). Jede sichtbare Änderung passt den öffentlichen Guide in drei Sprachen im selben Schritt an.

## 7. Aufbau

### 7.1 Routen

Die Regel «keine neue Route ohne Not» gilt. Vier sind begründet, alles andere läuft über ihre `action`:

| Route | Warum keine bestehende reicht |
|---|---|
| `app.messages.tsx` mit `?view=inbox\|chats\|campaigns\|knowledge` | Neuer Hauptbereich, passt zu keiner Seite. Eine Route, nicht vier. |
| `proxy.chat.tsx` | Öffentlicher Einstieg über den App Proxy, eigene Signaturprüfung und eigene Grenzen. |
| `webhooks.flow-send-email.tsx` (Phase 5) | Flow ruft eine feste URL auf, HMAC-signiert, mit eigener Antwortpflicht. |
| `webhooks.mail-events.tsx` (Phase 5) | Bounces und Beschwerden des Versanddienstes, dessen eigene Signatur. |

Einstellungen: neuer Tab in `app.settings.tsx`. Navigation: `messages` in `tabs` von `MainNavigation.tsx`, zwischen `seo` und `tasks`, mit Zähler für ungelesene Kundenfragen.

### 7.2 Module

```
app/services/messages/
  mail-connection.server.ts    IMAP/SMTP: prüfen, abholen, senden. Einziger Ort mit Mail-Zugangsdaten.
  mail-poll.service.ts         Takt, Sperre pro Postfach, Backoff
  mail-parse.server.ts         MIME → sicherer Text, Zitat abtrennen, Kontaktformular erkennen
  thread.server.ts             Zuordnung zu Gesprächen (Message-ID, In-Reply-To, References)
  message-ai.server.ts         sortieren, übersetzen, entwerfen, rückübersetzen
  classify.shared.ts           Kategorien, Regeln vor der KI, Prüfung der Antwort
  knowledge.server.ts          Suche für Mail UND Chat (eine Implementierung)
  chat-turn.server.ts          ein Gesprächsschritt
  chat-limits.server.ts        Grenzen und Kontingent
  privacy.server.ts            Auskunft, Löschung, Aufbewahrung
app/services/campaigns/        Phase 5
```

### 7.3 Datenmodell (additive Migrationen, alles pro `shop`)

| Modell | Inhalt |
|---|---|
| `MessageAccount` | Postfach, Art (`imap`, später `graph`, `gmail`), Zugangsdaten verschlüsselt, Zustand, `uidValidity`, letzte UID |
| `Conversation` | `channel` (`email`, `chat`, später mehr), Kunde (verschlüsselt, dazu `customerKey` als HMAC), Sprache, Status, Kategorie, Begründung, Erinnerung |
| `Message` | Richtung, Originaltext, Übersetzung plus Zielsprache, Zustand (`draft`, `sending`, `sent`, `failed`, `unknown`), `messageIdHeader` eindeutig pro Postfach |
| `MessageCategory`, `MessageRule` | Kategorien mit Prompt, Absenderregeln, Korrekturbeispiele |
| `KnowledgeEntry`, `KnowledgeEntryTranslation` | Fragen und Antworten, Stand der Quelle für «Übersetzung veraltet» |
| `MessagingSettings` | Instruktionen, Chat-Einstellungen, Aufbewahrung, Zustimmung |
| `ChatUsageDay` | Zähler pro Tag für Grenzen und Kontingent |
| `EmailTemplate`, `EmailTemplateTranslation`, `EmailSend`, `EmailSuppression`, `SenderDomain` | Phase 5 |

- Texte und Adressen liegen verschlüsselt (`encryptPII` und `encryptPayload` aus `encryption.server.ts`). Gesucht wird nach Adresse über den HMAC. Freitextsuche entschlüsselt höchstens die letzten 2000 Nachrichten im Speicher. Eine Volltextsuche in der Datenbank ist damit ausgeschlossen, bewusst.
- HTML und Anhänge werden **nicht** gespeichert, sondern beim Öffnen aus dem Postfach geholt. Das hält die Datenbank klein und die Zahl der Kopien bei eins.
- Jedes Modell gehört in `redactShopData`. Der Test in `gdpr.service.test.ts` erzwingt das für jedes Modell mit `shop`-Feld.

## 8. Posteingang und Spamfilter

### 8.1 Verbindung

- Bibliotheken: `imapflow`, `nodemailer`, `mailparser` (seit Phase 0 im Projekt). Die Verbindungsschicht steht und ist für den Posteingang gedacht: `mail-host.server.ts` (Prüfung des Hostnamens) und `mail-connection.server.ts` (Verbindung, Anmeldebremse, Grenzen für Datenmenge und Zeit). **Kein zweiter Weg zu IMAP oder SMTP daran vorbei.**
- **Nur mit TLS.** Ports: IMAP 993 und 143 mit STARTTLS, SMTP 465 und 587 mit STARTTLS.
- **Der Hostname kommt vom Händler, also SSRF-Schutz:** `private-host.ts` auf den Namen **und** auf die aufgelöste Adresse, verbunden wird mit genau dieser Adresse.
- **Falsches Passwort stoppt das Postfach nach zwei Versuchen**, bis der Händler es neu eingibt. Alle Shops teilen sich unsere festen IP-Adressen. Sperrt ein Hoster uns wegen eines Shops, sind alle Shops bei diesem Hoster betroffen. Der Zähler lebt heute im Prozess, für den Posteingang gehört er zusätzlich in die Datenbank (`MessageAccount`), sonst vergisst ihn jeder Neustart.
- **Laufzeit:** Abholen im bestehenden Webprozess, alle drei Minuten, höchstens 5 Postfächer gleichzeitig, Zeitgrenze pro Postfach, eigener Kill-Switch. **Datengrenze pro Abruf viel kleiner als die 64 MB der Probe:** Ein bösartiger Server bringt eine einzelne Verbindung damit auf bis zu 720 MB Arbeitsspeicher (gemessen), bei fünf gleichzeitig stünde der Webprozess still. Das Modul importiert nichts aus der Admin-API. So lässt es sich später in einen eigenen Dienst verschieben, ohne die IP-Freigabeliste von Shopify zu berühren.
- **Erster Abruf:** nur die letzten 30 Tage, höchstens 500 Mails. Ältere werden weder geladen noch von der KI gelesen.
- Gelesen wird nur `INBOX`, ohne den Gelesen-Status zu ändern (`BODY.PEEK`). Gesendete Antworten legen wir im Gesendet-Ordner des Postfachs ab, damit der Händler sie überall sieht.

### 8.2 Fremder Inhalt ist feindlich

- Anzeige in einem `iframe` mit `sandbox` ohne Skripte, HTML vorher durch DOMPurify. Externe Bilder erst nach Klick, denn sie sind oft Zählpixel.
- Grössengrenzen vor dem Laden (`BODYSTRUCTURE`), Grenze für MIME-Verschachtelung.
- **Prompt-Injection:** Mail und Chat stehen in der Anfrage als Daten in einem markierten Block. Die Modelle bekommen keine Werkzeuge, die etwas auslösen. Der schlimmste Fall ist eine falsche Kategorie oder ein schlechter Entwurf, den ein Mensch sieht.
- Automatische Mails (`Auto-Submitted`, `Precedence: bulk`) bekommen nie einen Entwurf.

### 8.3 KI-Ablauf

1. **Regeln ohne KI**: eigene Regeln, frühere Antwort, Bestellung (ab Phase 4), Listen-Header, Spam-Kopfzeile des Hosters.
2. **Sortieren** mit den Kategorien und bis zu 10 Korrekturbeispielen. Antwort als JSON, die Kategorie muss existieren, sonst «unsortiert».
3. **Sprache erkennen** mit `franc-min` (vorhanden), bei kurzen Texten durch die KI im selben Aufruf.
4. **Übersetzen in die App-Sprache**: sofort nur für Kundenfragen, sonst beim Öffnen. Das spart den grössten Teil.
5. **Entwerfen** aus Prompt, Gespräch und Wissen in der Kundensprache, danach die **Rückübersetzung als eigener Aufruf** aus dem Endtext. Beide tragen denselben Hash. Senden vergleicht ihn: Passt er nicht, wird zuerst neu übersetzt.
6. **Platzhalter** `[…]` sperren das Senden, geprüft auf dem Server.

Regeln aus dem bestehenden Code, die hier gelten:

- **Kein `Task` pro Nachricht und kein `taskId` am `AIService`.** Mit `taskId` schreibt der Dienst den vollen Prompt in `Task.prompt`, also Kundendaten im Klartext. Zählen läuft über neue Werte für `feature` (`messageSort`, `messageTranslate`, `messageReply`, `chat`).
- Eine Ablehnung bei der inklusiven KI (`ManagedAiRefusedError`) ist ein Zustand: Mail unsortiert und unübersetzt anzeigen, Grund nennen, nichts verwerfen, später nachholen.
- Kundentexte nie loggen, auch nicht an Sentry. Neue Felder in `sentry-scrub.js`, dazu ein Test mit Wächterzeichenketten wie bei `/admin`.
- Der KI-Hinweis (`AI_PROCESSING_CONSENT_VERSION`) deckt Kundennachrichten nicht ab. Es gibt eine **eigene Zustimmung beim Einschalten** des Nachrichtencenters, für eigenen Schlüssel **und** inklusive KI, die den Anbieter nennt. Ein Anbieterwechsel fragt neu.

### 8.4 Senden

- Zustand `sending` **vor** dem SMTP-Aufruf, eigene `Message-ID`, danach `sent`. Bricht die Verbindung nach der Übergabe ab, steht «unklar, bitte im Postfach prüfen». Es wird nie von selbst erneut gesendet.
- Doppelklick und zweiter Tab: Der Übergang `draft → sending` ist ein bedingtes Update.
- `In-Reply-To` und `References` setzen, Text und einfaches HTML, Signatur pro Sprache.
- Kontaktformular-Mails gehen an die Adresse des **Kunden**, nicht an Shopify. Format in Phase 0 messen (M4).

## 9. Chatbot

### 9.1 Storefront

- Neuer App-Embed `chat-widget.liquid` und ein App-Block `chat-inline.liquid` in der **einen** bestehenden Extension. Liquid-Budget heute: 75.3 von 100 KiB. Ziel für beide zusammen unter 6 KiB, die Logik liegt in `assets/`.
- `chat-widget.js` zeichnet nur den Knopf. `chat-panel.js` und CSS laden beim ersten Öffnen. Shopify erlaubt höchstens 10 Punkte Verlust bei Lighthouse, gemessen vor dem Deploy.
- Standortlogik aus `locale-switcher.js` (`_readMounts`, `_applyMount`) in ein gemeinsames Asset ziehen, keine zweite Kopie. Das Stapeln läuft über ein gemeinsames `window.__cpDock`, unabhängig von der Ladereihenfolge.
- Texte des Panels kommen beim Öffnen in der Shop-Sprache vom Server. Die Extension-Locales gibt es nur auf Deutsch, Englisch und Spanisch, das reicht für einen Shop mit sieben Sprachen nicht.
- Gesprächskennung im `localStorage` erst, wenn der Besucher etwas sendet. Vorher wird nichts gespeichert.
- Antworten werden als Text eingesetzt, nie als HTML. Links nur auf Ziele, die der Server mitgibt.

### 9.2 Ein Gesprächsschritt

1. App-Proxy-Signatur, Shop aktiv, Plan, eingeschaltet, Grenzen. **Vor** jedem Datenbankzugriff eine grobe Ratenbegrenzung.
2. **Verstehen** (kurzer Aufruf, JSON): Absicht, Suchbegriffe in Besucher- und Grundsprache, Filter.
3. **Finden**: Produkte aus der Datenbank (Titel, Beschreibung, Tags, Optionen, `ContentTranslation` der Sprache), Wissen, Richtlinien, Seiten. Suche mit Postgres-Volltext und Trigrammen. Eine Vektorsuche erst, wenn die Messung M8 sie verlangt.
4. **Live prüfen**: für höchstens 8 Kandidaten Preis des Landes, Verfügbarkeit und Sichtbarkeit im Onlineshop über die Admin-API (`getOfflineAdmin`, 60 s Zwischenspeicher). `status: ACTIVE` heisst nicht sichtbar, also fällt alles ohne Onlineshop-Adresse weg.
5. **Antworten** (JSON): Text, Produkt-IDs, Quellen, `needsHuman`, `unanswered`. Der Server verwirft jede ID, die nicht unter den Kandidaten war, und entfernt Preise aus dem Text.
6. Speichern, zählen, antworten.

Zwei feste Aufrufe statt Werkzeugaufrufen, weil unser `AIService` heute nur Text hinein und Text heraus kennt und der Chat mit allen sechs Anbietern laufen muss.

**Keine Streaming-Antwort in der ersten Fassung.** Der App Proxy puffert nach Berichten von Entwicklern, bis die Antwort fertig ist. Also «schreibt …» anzeigen. Ein direkter Weg zu unserem Server wäre möglich, braucht aber `allowed_sources`, CORS und eigene Besucher-Token. Das kommt nur, wenn die Wartezeit in M1 stört.

**Shopifys eigene Schnittstelle** (`/api/ucp/mcp`: `search_catalog`, `ask_business`) nur als Rückfall für Produkte über der Plangrenze. Die Vorgängerin wurde 2026 mit kurzer Frist abgelöst, darauf bauen wir nicht den Kern.

### 9.3 Schutz

- Grenzen pro Gespräch (30 Nachrichten), Nachricht (1000 Zeichen), IP-Hash, Shop und Tag, dazu die Monatsgrenze des Händlers. Bei Erreichen: freundlicher Hinweis und Kontaktformular, nie ein Fehler.
- **Eigenes Kontingent** neben dem Budget der inklusiven KI, unter eigenem Schlüssel gelesen **und** geschrieben (dieselbe Funktion, wie bei `managedPeriodKey`). Die Margenprüfung in `managed-ai-margin.test.ts` bekommt die neue Zeile.
- **Vorrang in der KI-Warteschlange:** Sie lässt standardmässig vier Aufrufe gleichzeitig zu (`AI_QUEUE_CONCURRENCY`), für alle Shops zusammen. Ein laufender Übersetzungslauf liesse Besucher warten. Ein Platz wird für Gespräche reserviert.
- `logged_in_customer_id` ist laut Entwicklerforum manchmal leer, obwohl jemand angemeldet ist. Leer heisst «unbekannt», nie «nicht angemeldet».
- **Bestellauskunft** (Phase 4) nur nach Abgleich von Bestellnummer **und** E-Mail, mit eigener enger Versuchsgrenze und derselben Antwort bei «falsch» und «gibt es nicht».

## 10. Datenschutz und Regeln

| Thema | Umsetzung |
|---|---|
| `customers/redact`, `customers/data_request` | Heute durchsuchen beide nur Sessions. Neu müssen sie Gespräche über `customerKey` finden, löschen und exportieren. **Teil von Phase 1**, nicht nachträglich. Wer nur geschrieben, aber nie bestellt hat, ist für Shopify kein Kunde, dafür kommt keine Löschanfrage. Deshalb gibt es im Gespräch zusätzlich «Alle Daten dieser Person löschen». |
| Aufbewahrung | Eigener Schritt im stündlichen Cleanup, Eintrag in [DATA_RETENTION_AND_CLEANUP.md](../architecture/DATA_RETENTION_AND_CLEANUP.md). Datenbank-Backups halten gelöschte Texte bis zu ihrem eigenen Ablauf, verschlüsselt. |
| Deinstallation | Zugangsdaten sofort löschen (wie jede Tabelle mit Zugangsdaten), Inhalte mit `redactShopData`. |
| Geschützte Kundendaten, Stufe 2 | Zugriffsprotokoll, verschlüsselte Backups, getrennte Testdaten, Plan für Vorfälle. Meldung eines Lecks innert 24 Stunden. Entwurf: [PROTECTED_CUSTOMER_DATA_REQUEST.md](../app-store/PROTECTED_CUSTOMER_DATA_REQUEST.md). |
| Auftragsverarbeitung | Vertragstext und Liste der Unterauftragnehmer auf der Website, `privacy.tsx` und `terms.tsx` anpassen. Den Text sollte jemand Rechtskundiges prüfen. |
| Eigener Schlüssel, Anbieter ausserhalb der EU | Vor dem Einschalten benennen, wohin die Mails gehen. Bei DeepSeek (China) Warnung mit eigener Bestätigung. |
| KI-Training | Shopify verbietet das Trainieren mit Händler- und Kundendaten. Wir trainieren nicht. Die Bedingungen der Anbieter je Tarif prüfen und dokumentieren. Korrekturen des Spamfilters sind Beispiele im Prompt **desselben** Shops, kein Training. |
| KI-Hinweis | Fest im Chat-Kopf und in der Begrüssung, in jeder Sprache, nicht abschaltbar. |
| Werbung | Nur `SUBSCRIBED`, Ein-Klick-Abmeldung (RFC 8058), Impressum Pflichtfeld, Abmeldung zurück an Shopify. |

## 11. Werbemails

- **Vorlage** als JSON aus Bausteinen, daraus erzeugt unser Renderer das Mail-HTML. Die KI übersetzt nur die Texte der Bausteine, nie HTML. Platzhalter wie `{{ vorname }}` sind geschützt und werden nach der Übersetzung gezählt, wie bei `translate-package-verify.shared.ts`.
- **Stufe 1:** Ausgabe als eigene Liquid-Mail pro Sprache für Shopify Messaging (höchstens 500 KB, `unsubscribe_link` Pflicht, `open_tracking` bei aktivem Öffnungstracking). Ob eine einzige Mail mit `customer_locale` alle Sprachen tragen kann, misst M5. Gefunden ist die Variable nur bei abgebrochenen Checkouts.
- **Stufe 2:** Erweiterung vom Typ `flow_action` mit `customer_reference` und `Marketing activity ID`, damit sie in Flow **und** in den Marketing-Automatisierungen erscheint. `action_run_id` ist der eindeutige Schlüssel in `EmailSend`, damit eine Wiederholung nie doppelt sendet. Sprache: `customer.locale`, sonst die Grundsprache.
- **Versanddienst:** Kandidaten sind Amazon SES (rund 0.10 USD pro 1000 Mails, Region in der EU), Postmark und Resend. Auswahl nach EU-Speicherung, Trennung der Absender je Händler und Preis. Shopify selbst verlangt 1 USD pro 1000 nach 10 000 Gratis-Mails. Am Versand verdienen wir also nichts, das Argument ist die Sprache.
- **Ruf der Absender:** eigene Domain je Händler (SPF, DKIM, DMARC), langsames Hochfahren, automatische Pause ab 0.1 % Beschwerden (Gmail und Yahoo ziehen die Grenze bei 0.3 %).
- **Neue Berechtigungen** (gebündelt in Phase 4): voraussichtlich `read_customers`, `write_customers` (Abmeldung), `read_orders`, `write_marketing_events`. Genaue Liste nach M6.

## 12. Phase 0: Messungen

**Stand 2026-12-25:** Die Werkzeuge für M1, M2, M3, M4, M7 und M8 sind gebaut (Einstellungen → Probes → Messages, nur im Development-Build), gemessen ist noch nichts. Bedienung: [MESSAGE_CENTER_PHASE0.md](../operations/MESSAGE_CENTER_PHASE0.md). M5 ist dort eine Anleitung, M6 wandert an den Anfang von Phase 5, weil es eine ausgelieferte Flow-Erweiterung braucht.

| # | Frage | Blockiert |
|---|---|---|
| M1 | App Proxy: längste erlaubte Antwortzeit, Pufferung, Verhalten unter Sprachpfaden | Phase 3 |
| M2 | Admin-API: Preis je Land, Verfügbarkeit und Onlineshop-Adresse mit den heutigen Berechtigungen, Kosten für 8 Produkte | Phase 3 |
| M3 | Railway: SMTP 465 und 587, IMAP 993 aus `production` und `Development` (Versand per SMTP nur im Pro-Plan, einzelne Berichte über Probleme mit 465) | Phase 1 |
| M4 | Kontaktformular-Mail von Shopify: Absender, `Reply-To`, Aufbau, Sprache | Phase 1 |
| M5 | Shopify Messaging: Gibt es die Kundensprache in eigenem Liquid bei Kampagnen und Automatisierungen? | Phase 5 |
| M6 | Flow-Aktion: Zeitgrenze, Wiederholungen, Nutzdaten, Prüfungsumfang, nötige Berechtigungen | Phase 5 |
| M7 | IMAP und SMTP gegen Hostpoint, Infomaniak, IONOS, Gmail mit App-Passwort | Phase 1 |
| M8 | Qualität: 40 erfundene Mails in 6 Sprachen (echte folgen in Phase 1 über das Testpostfach), vor Phase 3 dazu 60 Chatfragen je Sprache, pro Modell. Rückübersetzung auf Bedeutungsfehler prüfen. | Phasen 1 und 3 |
| M9 | Serverumzug in eine EU-Region nach [Runbook](../operations/RAILWAY_REGION_MOVE_EU.md). Die neuen Adressen zeigt Railway erst in der neuen Region, also Durchsetzung der Freigabeliste für die Dauer des Umzugs aus. | Phase 1 |

## 13. Umsetzung in Schritten

Ein Commit pro Zeile, jeder allein auslieferbar.

**Phase 1:** (1) Datenmodell, Löschung, Auskunft, Aufbewahrung. (2) Verbindung mit Prüfung und SSRF-Schutz, Einstellungstab, Zustimmung. (3) Abholen, Zerlegen, Zuordnen. (4) Seite, Liste, Gespräch, sichere Anzeige. (5) Übersetzen. (6) Antworten per Prompt, Rückübersetzung, Lückensperre. (7) Senden mit Zustand «unklar». (8) Guide, Datenschutzseite.

**Phase 2:** (1) Regeln und Kategorien. (2) KI-Sortierung, Begründung, Korrekturen. (3) Probelauf mit 50 Mails. (4) Status, Notiz, Erinnerung, Zähler im Tab. (5) Benachrichtigung über das SMTP des Händlers, dafür ist kein Versanddienst nötig.

**Phase 3:** (1) Wissen mit Übersetzung und Suche. (2) Gesprächsschritt mit Grenzen und eigenem Kontingent, ohne Widget, mit Probechat in der App. (3) Vorrang in der KI-Warteschlange. (4) Gemeinsame Standortlogik, Sprachwähler unverändert im Verhalten. (5) Widget und Baustein. (6) Übergabe und Übernahme. (7) «Konnte ich nicht beantworten».

**Phase 4:** (1) Berechtigungen in beiden TOMLs und `SHOPIFY_SCOPES`. (2) Kunde und Bestellungen neben dem Gespräch. (3) Bestellstatus in Entwurf und Chat.

**Phase 5:** (1) Vorlagen und Renderer. (2) KI-Text und Übersetzung. (3) Übernahme nach Shopify Messaging. (4) Absender-Domain, Versanddienst, Sperrliste. (5) Flow-Aktion. (6) Auswertung.

**Fertig heisst je Phase:** 1 — eine französische Mail wird deutsch gelesen und französisch beantwortet, die Antwort steht im Gesendet-Ordner, eine Löschanfrage entfernt beides. 2 — kein Absender mit früherer Antwort landet im Spam, der Probelauf ändert nichts. 3 — der Bot nennt in keiner Testfrage ein erfundenes Produkt oder einen falschen Preis und übergibt, wenn er nichts findet. 4 — ohne passende E-Mail gibt es keine Bestellauskunft. 5 — ein Ablauf in Flow verschickt eine Vorlage an drei Kunden in drei Sprachen, eine Wiederholung sendet nichts doppelt.

## 14. Regeln der Oberfläche, die hier leicht verletzt werden

- Einstellungen sind Entwürfe mit Speicherleiste, Schalter sind `ToggleRow`, Breiten und Ränder kommen aus den Tokens in `responsive.css`.
- Der getippte Prompt und die Antwort sind Entwürfe: Beim Wechsel des Gesprächs wird gefragt (`confirmNavigation`). Ein von der KI erzeugter Entwurf wird wie jedes KI-Ergebnis sofort gespeichert.
- Zeiten in der Liste über `formatDateTime` mit `useHydrated`, sonst Hydration-Fehler.
- Die Regeln für einsprachige Shops greifen **nicht** auf Posteingang und Chat-Übersicht: Übersetzt wird zwischen Kunde und Händler. Sie greifen beim Vorlagen-Editor.
- Das Abfragen neuer Nachrichten läuft über `appFetch` und zählt gegen `apiReadRateLimit`. Alle 30 Sekunden, nur bei sichtbarem Tab, und ohne die Aktivitätszählung des Shops auszulösen.

## 15. Quellen

- Shopify, E-Mail: [Weiterleitung und Hosting](https://help.shopify.com/en/manual/domains/email-forwarding-and-hosting), [Absenderadresse und Kontaktformular](https://help.shopify.com/en/manual/intro-to-shopify/initial-setup/setup-your-email)
- Shopify Inbox: [App-Eintrag mit KI-Agent](https://apps.shopify.com/inbox), [Wunsch nach einer Schnittstelle](https://community.shopify.com/t/feature-request-export-inbox-conversations-api-ai-integration/664433)
- Shopify Messaging: [Kampagnen und Sprache](https://help.shopify.com/en/manual/promoting-marketing/create-marketing/shopify-messaging/email/create-email/create-campaigns), [eigenes Liquid](https://help.shopify.com/en/manual/promoting-marketing/create-marketing/shopify-messaging/email/create-email/custom-liquid), [Preise](https://help.shopify.com/en/manual/promoting-marketing/create-marketing/shopify-messaging/email/pricing), [keine Schnittstelle](https://community.shopify.dev/t/reading-analytics-for-shopify-messages-email-app-not-possible/35183)
- Flow: [Marketing-Aktion bauen](https://shopify.dev/docs/apps/build/marketing-analytics/automations/create-marketing-automation-actions), [Endpunkte](https://shopify.dev/docs/apps/build/flow/actions/endpoints), [Verfügbarkeit](https://www.shopify.com/blog/what-is-marketing-automation)
- Storefront: [App Proxy](https://shopify.dev/docs/apps/build/online-store/app-proxies/authenticate-app-proxies), [Pufferung](https://community.shopify.com/t/how-can-shopify-app-proxy-be-configured-to-allow-sse/295440), [`logged_in_customer_id`](https://community.shopify.dev/t/logged-in-customer-id-erroneously-empty-with-new-customer-accounts-app-proxy/2204), [Ablösung der MCP-Schnittstelle](https://shopify.dev/changelog/posts/storefront-mcp-policies-and-faqs-tool-is-being-deprecated-in-favor-of-ucp-mcp-ask-tool), [Lighthouse-Grenze](https://shopify.dev/docs/apps/launch/shopify-app-store/best-practices)
- Regeln: [geschützte Kundendaten](https://shopify.dev/docs/apps/launch/protected-customer-data), [API-Bedingungen](https://www.shopify.com/legal/api-terms), [Anforderungen an E-Mail-Marketing-Apps](https://shopify.dev/docs/apps/launch/built-for-shopify/requirements), [KI-Verordnung Art. 50](https://www.goodwinlaw.com/en/insights/publications/2026/08/alerts-technology-dpc-eu-ai-act-transparency-obligations-now-in-force)
- Postfächer und Versand: [Gmail-Berechtigungen](https://developers.google.com/workspace/gmail/api/auth/scopes), [Sicherheitsprüfung bei Google](https://support.google.com/cloud/answer/13465431?hl=en), [Preise der Prüfung](https://www.stingrai.io/blog/google-casa-assessment-2026), [Microsoft SMTP](https://techcommunity.microsoft.com/blog/exchange/updated-exchange-online-smtp-auth-basic-authentication-deprecation-timeline/4489835), [Railway](https://docs.railway.com/networking/outbound-networking), [Amazon SES](https://aws.amazon.com/ses/pricing/), [Vorgaben für Massenversand](https://redsift.com/guides/bulk-email-sender-requirements)
