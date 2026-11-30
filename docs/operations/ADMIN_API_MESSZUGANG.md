# Admin-API-Messzugang am Live-Shop (lokal beim Owner)

Für Messungen direkt an der Shopify Admin GraphQL API, ohne die App, gibt es auf dem Rechner des Owners
ein Admin-Token für den Live-Shop des Owners. Es liegt **nicht** in diesem (öffentlichen) Repo.
Ein Agent in einer Cloud-Umgebung hat diesen Zugang nicht und muss die Messung beim Owner anfragen.

## Token

- Datei: `D:\Dev\Google-Ads-Tool\.env.secrets.enc`, Schlüssel `SHOPIFY_ACCESS_TOKEN` (Custom-App „Backend Connector“)
- Entschlüsselung: `patis_ads.shopify_auth.get_shopify_credentials()` aus `D:\Dev\Google-Ads-Tool\src`.
  Wo das Passwort steht, sagt `D:\Dev\Google-Ads-Tool\CLAUDE.md`, Abschnitt „Secrets & Konfiguration“.
  Stimmt es nicht mehr (`Wrong password or corrupted .env.secrets.enc`), muss der Owner es dort nachtragen.
- Mess-Helfer: `D:\Dev\cp-messung\tools\gql.py <version> <queryfile|-> [varsjson] [logname]`.
  Er gibt das Token nie aus, liest `extensions.cost` mit und wiederholt bei `THROTTLED`.
  Aufruf aus `D:\Dev\Google-Ads-Tool` mit `uv run python …`, damit dessen venv greift.

## Webhooks empfangen (Quick-Tunnel)

- `D:\Dev\cp-messung\bin\cloudflared.exe` (offizielles Release 2026.11.2, Signatur „Cloudflare, Inc.“) bleibt für künftige Messungen liegen.
- Empfänger: `python -I D:\Dev\cp-messung\tools\receiver.py` lauscht auf `127.0.0.1:8765` und schreibt nach `log\webhooks.jsonl`.
- Tunnel: `cloudflared.exe tunnel --no-autoupdate --url http://127.0.0.1:8765`. Die `https://…trycloudflare.com`-Adresse steht in der Ausgabe.
- Danach `webhookSubscriptionCreate` auf diese Adresse; **nach der Messung die Subscription löschen und beide Prozesse beenden.**
  Die HMAC wird nicht geprüft (kein App-Secret); zugeordnet wird über Produkt-GID und Inhalt.

## Regeln

Der Shop ist ein **Live-Shop**: Schreiben nur auf eigene Testobjekte mit Präfix `cp-probe-`, Produkte nur als Entwurf
(nicht veröffentlichen), danach alles abräumen und durch erneutes Lesen prüfen.
Auf dem Shop läuft eine Auto-Übersetzung, die Testprodukte nach einer Titeländerung übersetzt
(gesehen am 30.11.2026); bei Messungen mit Übersetzungen einplanen.

Letzte Messung: [CP_MESSBERICHT_2026-11-30.md](../reviews/CP_MESSBERICHT_2026-11-30.md).
