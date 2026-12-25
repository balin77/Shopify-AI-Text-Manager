# Serverumzug in die EU (Railway)

Runbook für den Umzug von `us-west2` nach **EU West, Amsterdam** (`europe-west4-drams3a`).
Er ist Entscheidung **E6** im [Plan des Nachrichtencenters](../plans/PLAN_MESSAGE_CENTER.md)
und Voraussetzung für dessen Phase 1. **Noch nicht durchgeführt.**

Stand der Angaben: Dezember 2026. Railways und Shopifys Seiten liessen sich aus der
Arbeitsumgebung nicht direkt öffnen, gelesen sind Suchauszüge daraus. Was nicht belegt ist, steht als
«unklar» da, und die Probe im Development-Environment (Schritt 1) beantwortet es, bevor Production dran ist.

## Was der Umzug bringt, und was nicht

- **Bringt:** Datenbank, Webserver und Volume-Backups liegen in den Niederlanden.
- **Bringt nicht:** Railway ist eine US-Firma und sagt laut Forum in keinem Plan vertraglich eine reine
  EU-Verarbeitung zu. Die Railway-**Logs** liegen unabhängig von der Region in den USA (darum nie Mailinhalte
  loggen). Die KI-Anbieter bleiben, wo sie sind.
- **Richtig formuliert** für Händler ist also: «Kundennachrichten werden in einem Rechenzentrum in den
  Niederlanden gespeichert.» Falsch wäre «alle Daten bleiben in der EU».
- **Nachteil:** Die Admin-Oberfläche wird für Händler in Amerika etwas langsamer, für Händler in Europa schneller.

## Die eine Falle: die IP-Adressen

Die festen ausgehenden Adressen gehören bei Railway **zur Region**. Nach dem Umzug sind es andere. Shopify
beantwortet jeden Admin-API-Aufruf von einer nicht freigegebenen Adresse mit `403`: Sync, Speichern und Webhooks
stehen dann für **alle** Shops still.

Die neuen Adressen sieht man laut Doku erst, **wenn der Dienst in der neuen Region steht**. «Zuerst eintragen,
dann umziehen» geht also vermutlich nicht. Der sichere Weg ist: Durchsetzung kurz ausschalten, umziehen, neue
Adressen eintragen, testen, wieder einschalten. Beim Ausschalten bleibt die Liste erhalten.

Nicht empfohlen: Railways Netz (ASN) freizugeben. Das liesse jeden anderen Railway-Kunden zu.

## Ablauf

### 1. Generalprobe im Development-Environment

- [ ] Grösse der Datenbank notieren (Railway → Postgres → Metrics), im Development **und** in Production.
- [ ] Region von **Postgres**, **Contentpilot** und **Db Backup dev** in einem Schritt auf `EU West (Amsterdam)`
      stellen und deployen. Zeit messen, bis `/health` wieder antwortet.
- [ ] Hat das Volume die Daten behalten? App öffnen, ein Produkt ansehen, eines speichern.
- [ ] **Static Outbound IPs** im Development einschalten. Beantwortet zwei offene Fragen:
      Sieht man die neuen Adressen schon vor dem Deploy? Bleiben sie nach einem zweiten Deploy gleich?
- [ ] Danach im Development wieder ausschalten, wenn sie dort nicht gebraucht werden.

Erst wenn das sauber lief, kommt Production.

### 2. Vorbereitung Production (am Tag davor)

- [ ] Ruhige Zeit wählen, aber **nicht** 02:00 UTC (dann läuft das Backup). Railway verschiebt das Volume, in dieser
      Zeit ist die App aus. Dauer: aus der Generalprobe, auf die Grösse der Production-Datenbank hochgerechnet.
- [ ] Prüfen, dass kein langer Lauf offen ist (Massenübersetzung, Crawl). Batch-Übersetzungen dürfen offen sein, ihr
      Zustand liegt in der Datenbank.
- [ ] `Db Backup` von Hand starten und im R2-Bucket nachsehen, dass der Dump da ist. Dazu ein Volume-Snapshot bei Railway.
- [ ] Heutige feste Adressen und die Shopify-Liste aufschreiben (**nicht** in dieses Repo, es ist öffentlich).

### 3. Umzug

1. [ ] Shopify Dev Dashboard → ContentPilot AI → IP-Freigabeliste: **Durchsetzung aus**. Uhrzeit notieren.
       Laut Forum liegt die Liste inzwischen unter *Organization settings → Network policies*.
2. [ ] Railway, Environment `production`: Region von **Postgres**, **Contentpilot**, **Db Backup** und
       **Db Space Checker** auf `EU West (Amsterdam)`, **zusammen** in einem Deploy. Nie nur die App oder nur die
       Datenbank: Jede Abfrage ginge sonst über den Atlantik.
3. [ ] Warten, bis Postgres läuft und `/health` antwortet.
4. [ ] Contentpilot → Settings → Networking: Static Outbound IPs sind an? Neue Adressen ablesen. Zeigt Railway einen
       ausstehenden Deploy, auslösen: Der Verkehr wechselt laut Doku erst danach auf die festen Adressen.
       «Outbound IPv6» bleibt **aus**, die festen Adressen sind nur IPv4.
5. [ ] Neue Adressen **zusätzlich** in Shopifys Liste eintragen, die alten vorerst stehen lassen. «Test» ausführen.
6. [ ] In der App ein Produkt speichern, einen Einzel-Reload und einen Webhook auslösen (Titel im Shopify-Admin
       ändern). «Test» wiederholen: Die Zahl der Aufrufe steigt, die der blockierten bleibt gleich. Laut Forum
       hinkt die Anzeige einige Minuten nach.
7. [ ] **Durchsetzung ein.**
8. [ ] In den Production-Logs nach `403` und `IP_ALLOWLIST_403` suchen, sofort, nach einer Stunde, am nächsten Morgen.

Die Durchsetzung soll nur für die Dauer des Umzugs aus sein. Shopify verlangt sie für öffentliche Apps.

### 4. Danach

- [ ] In [`.railway/railway.ts`](../../.railway/railway.ts) `"us-west2"` an allen drei Stellen ersetzen. **Am selben Tag:**
      Der nächste `railway config apply` zöge die Dienste sonst zurück in die USA.
- [ ] Die alten Adressen nach einer Woche ohne `403` aus Shopifys Liste nehmen. Railway teilt sie mit anderen Kunden.
- [ ] Backup-Lauf der folgenden Nacht prüfen.
- [ ] R2-Bucket der Backups: Liegt er in der EU? Die Region lässt sich nachträglich nicht ändern, nötig wäre ein neuer
      Bucket mit EU-Jurisdiktion und gesetztem `R2_ENDPOINT` ([RAILWAY-SETUP.md](../../RAILWAY-SETUP.md)).
- [ ] Datenschutzseite: Speicherort ergänzen.
- [ ] Abschnitt «IP allowlist» in [CLAUDE.md](../../CLAUDE.md) und dieses Runbook mit den gemessenen Werten nachführen.

## Zurück

Region wieder auf `us-west2`, gleicher Ablauf, gleiche Ausfallzeit. Auch dann gelten **andere** Adressen als sicher,
nicht die alten: Railway garantiert nicht, dass dieselben zurückkommen. Also wieder zuerst die Durchsetzung aus.

Kommt die Datenbank nicht hoch: nicht weiter umziehen, sondern Volume-Snapshot, danach der Dump aus R2
(`pg_restore`, [RAILWAY-SETUP.md](../../RAILWAY-SETUP.md)).

## Was während der Ausfallzeit passiert

- Webhooks: Shopify stellt sie erneut zu. Was trotzdem verloren geht, gleicht die App für Produkte und Kollektionen
  ab, sobald der Händler sie wieder öffnet ([SYNC_AND_WEBHOOKS.md](../architecture/SYNC_AND_WEBHOOKS.md)).
- Storefront: Theme-Blöcke laufen weiter, denn sie liegen bei Shopify. Was über den App Proxy kommt (die dynamischen
  Übersetzungen, Messwerte), fehlt so lange.
- Händler sehen in der App eine Fehlerseite. Ein Hinweis vorab lohnt sich nur, wenn die Generalprobe mehr als
  etwa zehn Minuten ergibt.

## Quellen

- [Regions](https://docs.railway.com/deployments/regions) und
  [Static Outbound IPs](https://docs.railway.com/networking/static-outbound-ips) (Railway)
- [Data residency, Forum](https://station.railway.com/questions/data-residency-storage-region-for-volu-f90b5ca6) (Railway)
- [Restrict API access with an IP allowlist](https://shopify.dev/docs/apps/build/dev-dashboard/ip-allowlist) (Shopify)
- [Manage IP allowlists in bulk, Forum](https://community.shopify.dev/t/manage-ip-allowlists-in-bulk-across-your-organizations-apps/40902) (Shopify)
