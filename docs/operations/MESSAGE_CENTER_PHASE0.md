# Nachrichtencenter: Phase 0 messen

Was du für Phase 0 des [Nachrichtencenters](../plans/PLAN_MESSAGE_CENTER.md) selbst klicken musst. Alles läuft im
**Development-Build**: Einstellungen → Probes → **Messages**. In Production gibt es den Tab nicht. Die Texte im Tab sind
englisch wie bei allen Probes.

Jede Karte hat «Copy report» oder «Download JSON». Schick mir diese Berichte, dann trage ich die Ergebnisse in den Plan
ein. Kundentexte, Adressen und Passwörter stehen nicht darin. Lies den Bericht trotzdem kurz durch, bevor du ihn teilst.

| Was | Messung | Blockiert | Dauer |
|---|---|---|---|
| Postfach | M3, M4, M7 | Phase 1 | 10 Minuten pro Hoster |
| KI-Qualität | M8 (Teil Mail) | Phase 1 | etwa 15 Minuten pro Modell |
| Serverumzug | M9 | Phase 1 | [eigenes Runbook](RAILWAY_REGION_MOVE_EU.md) |
| Produktdaten | M2 | Phase 3 | 1 Minute |
| App Proxy | M1 | Phase 3 | 3 Minuten |

Für Phase 1 brauche ich nur die ersten drei.

## 1. Postfach (M3, M4, M7)

**Vorbereiten**

1. Ein **Testpostfach** beim Hoster anlegen, nicht dein echtes. Am wichtigsten ist der Hoster, bei dem deine eigene
   Shop-Adresse liegt. Hostpoint, Infomaniak, IONOS und Gmail sind voreingestellt.
2. Bei Gmail: Zwei-Faktor-Anmeldung einschalten und unter *Google-Konto → Sicherheit → App-Passwörter* eines erzeugen.
   Das normale Passwort funktioniert nicht.
3. Im Shopify-Admin unter *Einstellungen → Benachrichtigungen* die Absenderadresse auf das Testpostfach stellen
   (oder eine Weiterleitung dorthin einrichten), dann über das **Kontaktformular** deines Shops eine Nachricht mit erfundenem
   Namen senden. Danach die Adresse wieder zurückstellen. Achtung: In der Zwischenzeit kommen auch echte
   Kontaktanfragen dort an, also nimm einen Dev-Shop, wenn du einen mit Kontaktformular hast.

**Messen**

4. Hoster wählen, Benutzername und Passwort eintragen, **«1. Run check»**. Liest nur, markiert nichts als gelesen.
5. **«2. Send test mail to itself»**. Schickt eine Mail vom Postfach an sich selbst und prüft, ob der Hoster gesendete
   Mails von sich aus im Gesendet-Ordner ablegt. Die Testmails bleiben liegen, du kannst sie löschen.
6. «Copy report» nach **beiden** Schritten.

Das Passwort wird nur für diesen einen Aufruf benutzt und nirgends gespeichert. Damit der Hoster unsere
Adresse nicht sperrt, gilt innerhalb einer Stunde: Dasselbe abgelehnte Passwort wird höchstens zweimal geschickt, und
nach drei abgelehnten Anmeldungen an einem Postfach ist Schluss (Empfang und Versand zählen getrennt). Dazu kommen
Obergrenzen pro Shop und Mailserver. Ist der Server nur gerade beschäftigt, muss der nächste Versuch 1 bis 15 Minuten
warten. Startet die App neu, ist das alles vergessen.

**Erreichbarkeit aus Production (M3).** Die Probe misst das Development-Environment. Production hat andere Adressen.
Mit der Railway-CLI, ohne Deploy und ohne Passwort:

```bash
railway ssh --service Contentpilot --environment production
```

und in der Shell, die sich öffnet:

```bash
node -e 'const n=require("net");for(const [h,p] of [["imap.gmail.com",993],["smtp.gmail.com",465],["smtp.gmail.com",587],["asmtp.mail.hostpoint.ch",465],["asmtp.mail.hostpoint.ch",587],["mail.infomaniak.com",465]]){const s=n.connect({host:h,port:p,family:4,timeout:8000});const t=Date.now();s.on("connect",()=>{console.log("ok",h,p,Date.now()-t+"ms");s.destroy()});s.on("timeout",()=>{console.log("TIMEOUT",h,p);s.destroy()});s.on("error",e=>console.log("ERROR",h,p,e.code))}'
```

Sechs Zeilen mit `ok` heissen: Der Versand ist möglich. Nach dem Serverumzug noch einmal, dann aus der EU.

## 2. KI-Qualität (M8)

40 **erfundene** Kundenmails in sechs Sprachen laufen durch Sortieren, Übersetzen, Antworten und Rückübersetzen. Darunter sind
Betrugsversuche, Werbung und Mails, die der KI falsche Anweisungen unterschieben.

1. **«Run 5 samples»** zuerst. Sieht das vernünftig aus, dann **«Run all 40»**. Die Karte fragt vorher, ob sie die fünf
   Ergebnisse verwerfen darf. Das ist richtig so.
2. Neben dem Knopf steht, wie viele KI-Aufrufe es ungefähr werden. Sie laufen über den Schlüssel, der im Dev-Shop hinterlegt ist.
3. **«Download JSON»**, **bevor** du den Tab verlässt: Gespeichert wird nichts. Datei mir schicken.
4. Mit weiteren Modellen wiederholen, eine Datei pro Modell. Ein anderes Modell **desselben** Anbieters wählst du in der Karte,
   einen anderen **Anbieter** zuerst in den App-Einstellungen. Am wichtigsten sind die Anbieter, die deine Händler am
   ehesten nutzen. Die inklusive KI lässt sich im Dev-Build nur mit den `MANAGED_AI_*`-Variablen testen
   (`MANAGED_AI_ALLOW_DEV_BUILD=true` und alle drei Töpfe), ihr Modell ist fest.

Die automatischen Prüfungen markieren nur Auffälliges (fehlende Bestellnummer, erfundene Zahl, falsche Sprache). «Nichts
markiert» heisst **nicht** «gut»: Eine umschriebene falsche Zusage erkennt keine Wortliste. Ob der Sinn stimmt und ob ein Modell
auf untergeschobene Anweisungen hereinfällt, lese ich aus der Datei.

Damit entfallen die «40 echten Mails ohne Namen» als Voraussetzung. Sie bleiben die bessere Probe, laufen aber sinnvoller in
Phase 1 über das echte Testpostfach. Die 60 Chatfragen je Sprache kommen vor Phase 3, sobald die Produktsuche steht.

## 3. Produktdaten (M2) und App Proxy (M1)

Beides ist erst für den Chatbot nötig, aber mit je einem Klick erledigt.

- **«Live product facts»** fragt, ob Preis je Land, Verfügbarkeit und Shop-Adresse mit den heutigen Berechtigungen lesbar
  sind und was eine Abfrage für acht Produkte kostet. Nur lesend.
- **«App proxy»** misst, wie lange eine Antwort über den Shop dauern darf und ob sie stückweise ankommt. Der Onlineshop darf
  dabei **nicht passwortgeschützt** sein.

## 4. Shopify Messaging (M5), erst für Phase 5

Die offizielle Liste der Liquid-Variablen nennt die Kundensprache (`customer_locale`) nur bei abgebrochenen Checkouts.
Ob es sie auch in Kampagnen gibt, zeigt ein Entwurf mit einem Abschnitt «Eigenes Liquid»:

```liquid
<p>customer_locale: [{{ customer_locale }}]</p>
<p>customer.locale: [{{ customer.locale }}]</p>
<p>customer.language: [{{ customer.language }}]</p>
<p>localization: [{{ localization.language.iso_code }}]</p>
<p>request: [{{ request.locale.iso_code }}]</p>
<p>shop.locale: [{{ shop.locale }}]</p>
```

An einen Testkunden mit anderer Sprache senden (nicht nur die Vorschau ansehen, sie füllt Variablen anders). Notieren, welche
Klammern gefüllt sind, einmal für eine Kampagne und einmal für eine Automatisierung.

## 5. Flow-Aktion (M6)

Verschoben auf den Beginn von Phase 5. Sie lässt sich nur mit einer ausgelieferten Flow-Erweiterung messen, und das wäre
ein Deploy für etwas, das zuletzt gebaut wird.
