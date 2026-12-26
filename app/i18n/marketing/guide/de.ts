import type { GuideCopy } from "./types";

export const guideDe: GuideCopy = {
  categories: {
    "getting-started": {
      title: "Erste Schritte",
      intro: "Installieren, den KI-Anbieter verbinden und sich in der App zurechtfinden.",
    },
    "ai-content": {
      title: "Inhalte mit KI erstellen",
      intro: "Texte schreiben, verbessern und neue Inhalte anlegen — mit Ihren eigenen Vorgaben.",
    },
    translations: {
      title: "Übersetzungen",
      intro: "Jede Sprache, jeder Markt und jeder Text Ihres Shops — und was passiert, wenn sich das Original ändert.",
    },
    bulk: {
      title: "Bulk-Editor",
      intro: "Den ganzen Katalog in einer Tabelle bearbeiten, exportieren, importieren und fehlende Übersetzungen ergänzen.",
    },
    media: {
      title: "Bilder & Medien",
      intro: "Der Image Variant Manager, Alt-Texte und die Bildverarbeitung.",
    },
    seo: {
      title: "Keywords & SEO",
      intro: "Keywords planen, den eigenen Shop crawlen und technische SEO-Themen in Ordnung bringen.",
    },
    "ai-visibility": {
      title: "Sichtbarkeit in KI-Assistenten",
      intro: "Was ChatGPT, Perplexity & Co. über Ihren Shop lesen können — und wie Sie das steuern.",
    },
    "shop-data": {
      title: "Produktdaten & Shop-Texte",
      intro: "Merchandising-Angaben, Preise, Lager, Kollektionsregeln und die Texte rund um den Checkout.",
    },
  },

  topics: {
    setup: {
      title: "Installation und erste Synchronisation",
      summary:
        "Wie Sie die App installieren, was beim ersten Start passiert und warum die App mit einer lokalen Kopie Ihrer Inhalte arbeitet.",
      sections: [
        {
          heading: "Installieren",
          paragraphs: [
            "ContentPilot AI wird über den Shopify App Store installiert. Shopify zeigt Ihnen dabei, welche Daten die App lesen und schreiben darf — installiert wird erst, wenn Sie dort zustimmen. Danach öffnet sich die App direkt in Ihrem Shopify-Admin.",
          ],
        },
        {
          heading: "Die erste Synchronisation",
          paragraphs: [
            "Beim ersten Start liest die App Ihre Inhalte aus Shopify ein: Produkte, Kollektionen, Seiten, Blogs, Artikel, Menüs, Metaobjekte und die dazugehörigen Übersetzungen. Je nach Katalog dauert das einige Sekunden bis wenige Minuten; der Fortschritt läuft als Aufgabe im Hintergrund.",
            "Die App arbeitet mit dieser lokalen Kopie, damit Listen, Filter und die Übersichten schnell sind. Geschrieben wird aber immer zuerst in Shopify — erst wenn Shopify eine Änderung bestätigt, gilt sie als gespeichert.",
          ],
        },
        {
          heading: "Neu laden",
          paragraphs: [
            "Produkte und Kollektionen hält die App über Shopifys Webhooks automatisch aktuell. Seiten, Blogs und Artikel haben keine solchen Benachrichtigungen; ändern Sie diese ausserhalb der App, laden Sie den einzelnen Eintrag über den Neu-laden-Knopf im Editor. Ganz neu angelegte Inhalte erscheinen nach einer vollständigen Synchronisation.",
          ],
        },
      ],
      tips: [
        "Wie viele Produkte, Sprachen und Inhaltstypen Sie bearbeiten können, hängt von Ihrem Plan ab. Die aktuelle Nutzung sehen Sie unter Einstellungen → Plan.",
        "Meldet die App, dass sie kurz ausgelastet ist, macht sie von selbst weiter. Teilt sie mit, dass etwas nicht ausgeführt werden konnte, warten Sie eine Minute, prüfen Sie Ihre letzte Änderung und wiederholen Sie den Schritt.",
      ],
    },

    "ai-providers": {
      title: "KI-Anbieter und API-Schlüssel",
      summary:
        "Die KI kann im Plan enthalten sein, oder Sie nutzen Ihren eigenen Zugang. So funktioniert beides, und so wählen Sie Modell und Limits.",
      sections: [
        {
          heading: "Ihr eigener Schlüssel",
          paragraphs: [
            "ContentPilot AI schreibt mit dem KI-Anbieter, den Sie verbinden: Anthropic (Claude), OpenAI, Google Gemini, DeepSeek, Grok oder HuggingFace. Sie hinterlegen dafür Ihren eigenen API-Schlüssel — die Kosten und die Wahl des Modells bleiben damit bei Ihnen.",
            "Ein gespeicherter Schlüssel wird aus Sicherheitsgründen nie wieder angezeigt: Das Feld bleibt leer und zeigt nur „Gespeichert“ mit den letzten vier Zeichen, damit Sie den Schlüssel wiedererkennen. Lassen Sie das Feld leer, bleibt der Schlüssel erhalten; tippen Sie einen neuen ein, ersetzt er den alten. Zum Löschen klicken Sie „Schlüssel entfernen“ und speichern.",
          ],
          steps: [
            "Bei einem Anbieter ein Konto anlegen und einen API-Schlüssel erzeugen.",
            "In der App Einstellungen → KI-API-Zugang öffnen und den Schlüssel beim passenden Anbieter eintragen.",
            "Den bevorzugten Anbieter und das Modell wählen, dann speichern.",
          ],
        },
        {
          heading: "KI im Plan enthalten",
          paragraphs: [
            "Statt eines eigenen Schlüssels können Sie einen Plan mit enthaltener KI wählen. Unter Einstellungen → Plan schalten Sie oben „Mit enthaltener KI“ ein: Die Karten zeigen dann den Preis mit KI und wie viel Arbeit darin ungefähr enthalten ist. Den Plan wechseln Sie wie gewohnt mit dem Knopf auf der jeweiligen Karte.",
            "Welche KI verwendet wird, entscheidet allein Ihr Plan: Mit einem KI-Plan arbeitet die App mit der enthaltenen KI. Ohne KI-Plan nutzt sie Ihren eigenen Schlüssel, sobald einer hinterlegt ist. Ist weder das eine noch das andere vorhanden, können Sie die enthaltene KI einmalig kostenlos ausprobieren.",
            "Bevor die enthaltene KI arbeitet, bestätigen Sie einmal unter Einstellungen → KI-API-Zugang, dass Ihre Inhalte dafür an die genannten KI-Anbieter gesendet werden dürfen. Dort sehen Sie auch, wie viel des enthaltenen Volumens im aktuellen Abrechnungszeitraum schon verbraucht ist.",
            "Ist das Volumen aufgebraucht, arbeitet die App mit Ihrem eigenen Schlüssel weiter, falls Sie einen hinterlegt haben. Sonst geht es im nächsten Abrechnungszeitraum weiter. Übersetzungen werden dabei nie gelöscht, nur weil das Volumen aufgebraucht ist.",
          ],
        },
        {
          heading: "Limits pro Minute",
          paragraphs: [
            "Für jeden Anbieter lassen sich Tokens und Anfragen pro Minute begrenzen. Das ist vor allem bei grossen Läufen wichtig, etwa beim Übersetzen eines ganzen Katalogs: Setzen Sie die Werte nicht höher, als Ihr Anbieter-Konto erlaubt, sonst lehnt der Anbieter Anfragen ab.",
          ],
        },
        {
          heading: "Bilder an die KI senden",
          paragraphs: [
            "Ob die KI Ihre Produktbilder ansehen darf, ist eine einzige Einstellung für den ganzen Shop (Einstellungen → KI-Anweisungen → Allgemein). Standardmässig ist sie aus. Eingeschaltet beschreibt ein Alt-Text das tatsächliche Bild, und Produkttexte können sichtbare Details aufgreifen. HuggingFace und DeepSeek unterstützen keine Bilder.",
          ],
        },
      ],
      tips: [
        "Der Schlüssel wird verschlüsselt gespeichert. Ersetzen Sie ihn bei Verdacht auf Missbrauch beim Anbieter und tragen Sie den neuen ein.",
      ],
    },

    "app-tour": {
      title: "Aufbau der App",
      summary: "Die fünf Hauptbereiche — Inhalte, Bulk, SEO, Aufgaben, Einstellungen — und wo Sie was finden.",
      sections: [
        {
          heading: "Die Hauptnavigation",
          paragraphs: ["Oben in der App finden Sie fünf Bereiche:"],
          list: [
            "Inhalte — der Editor für jeden Inhaltstyp: Katalog (Produkte, Kollektionen, Abo-Pläne), Online Store (Blogs, Seiten, Richtlinien, Menüs, Metaobjekte, Filter, Cookie-Banner), Theme-Texte, Systemtexte und Direktübersetzungen.",
            "Bulk — der Bulk-Editor, eine Tabelle über den ganzen Shop.",
            "SEO — Übersicht, Analyse (Ladezeit, Crawl, hreflang), Rankings (Keywords, Search Console), Verlinkung (Weiterleitungen, interne Links) und Technik (strukturierte Daten, Sitemap, IndexNow, KI-Suche).",
            "Aufgaben — alles, was im Hintergrund läuft.",
            "Einstellungen — KI-Zugang, KI-Anweisungen, Glossar, SEO-Einstellungen, Plan.",
          ],
        },
        {
          heading: "Speichern",
          paragraphs: [
            "Was Sie tippen, wird erst geschrieben, wenn Sie speichern. Sobald Sie etwas ändern, erscheint oben Shopifys Speicherleiste mit „Speichern“ und „Verwerfen“. Das gilt auch für Schalter in den Einstellungen: Eine Änderung ist ein Entwurf, bis Sie sie speichern.",
            "Die Knöpfe für KI und Kopieren in den Editoren speichern dagegen sofort — aber nur das eine Feld, auf das sie wirken: ein übernommener KI-Vorschlag, eine Übersetzung in die gerade offene Sprache, ein kopierter Text. Was Sie in anderen Feldern getippt und noch nicht gespeichert haben, bleibt ein Entwurf. Solange ein solches Speichern noch läuft, wechselt die App nicht die Sprache, den Markt oder das Produkt, sondern bittet Sie, einen Moment zu warten und dann erneut zu wechseln. Knöpfe, die den Text der Hauptsprache in alle Sprachen kopieren oder übersetzen, sind gesperrt, solange dieser Text ungespeicherte Änderungen hat — speichern Sie ihn zuerst. Im Bulk-Editor bleibt alles ein Entwurf, bis Sie dort speichern.",
          ],
        },
        {
          heading: "Einsprachige Shops",
          paragraphs: [
            "Hat Ihr Shop nur eine Sprache, blendet die App die Sprachleisten aus. Übersetzungsknöpfe bleiben sichtbar, aber ausgegraut, mit dem Hinweis, dass eine zweite Sprache nötig ist — so sehen Sie, was möglich wäre.",
          ],
        },
      ],
    },

    "storefront-embeds": {
      title: "App-Einbettungen im Theme aktivieren",
      summary:
        "Einige Funktionen brauchen einen kleinen Baustein in Ihrer Storefront. So schalten Sie die App-Einbettungen ein — ohne Ihren Theme-Code anzufassen.",
      sections: [
        {
          heading: "Was eine App-Einbettung ist",
          paragraphs: [
            "Shopify erlaubt Apps, über „App-Einbettungen“ Funktionen in die Storefront zu bringen, die Sie im Theme-Editor ein- und ausschalten. ContentPilot AI verändert Ihren Theme-Code nie; alles, was auf der Storefront erscheint, läuft über diese Schalter.",
          ],
          list: [
            "Strukturierte Daten (JSON-LD) — Markup für Rich Results bei Google.",
            "Open Graph / Social-Vorschauen — Bild, Titel und Beschreibung beim Teilen von Links.",
            "Varianten-Galerie — zeigt pro Variante die passenden Bilder.",
            "Sprach- und Länderauswahl — ein Umschalter auf Basis von Shopifys eigener Lokalisierung.",
            "Direktübersetzungen — übersetzt Texte anderer Apps.",
            "Bilder und Videos je Sprache — zeigt die Produktbilder und -videos, die Sie pro Sprache oder Markt ersetzt haben.",
            "Web Vitals — misst die Ladezeit bei echten Besuchern.",
          ],
        },
        {
          heading: "Aktivieren",
          paragraphs: [],
          steps: [
            "In der App Inhalte → Theme → App-Einbettungen öffnen (oder den Hinweis im jeweiligen Bereich nutzen).",
            "Beim gewünschten Baustein auf den Aktivieren-Knopf klicken — der Theme-Editor öffnet sich mit der Einbettung vorausgewählt.",
            "Den Schalter einschalten, gegebenenfalls Einstellungen anpassen und das Theme speichern.",
          ],
        },
      ],
      tips: [
        "Liefert Ihr Theme ein Markup schon selbst aus, schalten Sie denselben Typ in der App ab — doppeltes Markup führt zu Warnungen in der Search Console. Die App prüft das für Sie (siehe „Strukturierte Daten“).",
      ],
    },

    tasks: {
      title: "Aufgaben und Hintergrundprozesse",
      summary: "Lange Arbeiten laufen als Aufgaben im Hintergrund. So behalten Sie den Überblick.",
      sections: [
        {
          heading: "Was eine Aufgabe ist",
          paragraphs: [
            "Übersetzen in alle Sprachen, grosse Bulk-Speichervorgänge, ein Crawl, KI-Läufe über viele Einträge: Alles, was länger als einen Moment dauert, startet als Aufgabe. Sie können währenddessen weiterarbeiten oder die Seite verlassen.",
            "Die Glocke oben in der App zeigt, wie viele Aufgaben laufen, und meldet, wenn eine fertig ist. Unter „Aufgaben“ finden Sie die vollständige Liste mit Status, Fortschritt und — bei Fehlern — dem Grund.",
          ],
        },
        {
          heading: "Die Status",
          paragraphs: [],
          list: [
            "Wartend — die Aufgabe steht in der Warteschlange.",
            "Läuft — sie wird gerade bearbeitet.",
            "Abgeschlossen — alles hat geklappt.",
            "Mit Fehlern abgeschlossen — ein Teil ist gelungen, der Rest ist einzeln aufgeführt.",
            "Fehlgeschlagen — nichts wurde geschrieben; der Grund steht in der Aufgabe.",
          ],
        },
      ],
      tips: [
        "Startet eine Aufgabe im Bulk-Editor, lädt die Tabelle sich selbst neu, sobald sie fertig ist — Sie müssen nicht manuell aktualisieren.",
      ],
    },

    "content-editor": {
      title: "Der Inhalts-Editor",
      summary:
        "Ein Editor für Produkte, Kollektionen, Seiten, Artikel und mehr: Liste links, Felder in der Mitte, SEO-Seitenleiste rechts.",
      sections: [
        {
          heading: "Aufbau",
          paragraphs: [
            "Jeder Inhaltstyp öffnet denselben Editor. Links wählen Sie den Eintrag aus einer durchsuchbaren Liste, in der Mitte bearbeiten Sie seine Felder, rechts zeigt die Seitenleiste SEO-Score, Keywords, Lesbarkeit und die strukturierten Daten dieses Eintrags.",
            "Oben steht die Sprachleiste. In der Hauptsprache bearbeiten Sie das Original, in jeder anderen Sprache die Übersetzung. Farbige Markierungen zeigen, wo eine Übersetzung fehlt.",
          ],
        },
        {
          heading: "Felder",
          paragraphs: [
            "Textfelder (Titel, Beschreibung, SEO-Titel, Meta-Beschreibung, Handle) haben unter sich eine Leiste mit KI-Knöpfen: generieren (bei leerem Feld) bzw. verbessern, formatieren und übersetzen. Jedes Feld hat ein Fragezeichen, das erklärt, wofür es gut ist, und einen Knopf zum Leeren.",
            "Im Bereich „Details“ stehen die Angaben, die nicht übersetzt werden: Hersteller, Tags, Kategorie, Kollektionen, Theme-Vorlage, Sichtbarkeit — bei Produkten zusätzlich Preise, Lager und Vertriebskanäle.",
          ],
        },
        {
          heading: "Speichern und Verwerfen",
          paragraphs: [
            "Geänderte Felder werden gesammelt, bis Sie speichern. Gespeichert werden nur die Felder, die Sie tatsächlich geändert haben — ein neuer Titel überschreibt also nicht versehentlich Tags oder die Beschreibung.",
          ],
        },
      ],
    },

    "ai-generate": {
      title: "Texte generieren, verbessern und formatieren",
      summary: "Die KI-Knöpfe an jedem Textfeld — und was sie jeweils mit Ihrem Text machen.",
      sections: [
        {
          heading: "Generieren oder verbessern — ein Knopf",
          paragraphs: [
            "Unter jedem Textfeld sitzt ein KI-Knopf, dessen Beschriftung sich nach dem Feld richtet. Ist das Feld leer, heisst er „Mit KI generieren“ und schreibt einen neuen Text. Die KI bekommt dafür den Kontext des Eintrags — Titel, Produkttyp, Tags und, wenn erlaubt, das Bild — sowie Ihre Anweisungen für dieses Feld.",
            "Steht schon Text im Feld, heisst derselbe Knopf „Mit KI verbessern“ und formuliert den vorhandenen Text frei neu: klarer, besser strukturiert, näher an Ihren Stilvorgaben und an den zugewiesenen Keywords.",
            "Vor dem Start können Sie der KI eine eigene Anweisung für genau diesen Durchgang mitgeben, etwa „Die Wollqualität hervorheben“. Sie hat Vorrang vor allen anderen Regeln.",
          ],
        },
        {
          heading: "Formatieren",
          paragraphs: [
            "Ändert nicht den Inhalt, sondern nur die Form: Gross- und Kleinschreibung, Satzzeichen, Absätze und Listen. Nützlich, um viele Produkte einheitlich aussehen zu lassen.",
          ],
        },
        {
          heading: "Vorschlag annehmen",
          paragraphs: [
            "Das Ergebnis erscheint zuerst als Vorschlag über dem Feld. „Übernehmen“ setzt ihn ins Feld und speichert genau dieses eine Feld sofort — andere Felder, in denen Sie noch ungespeicherte Änderungen haben, bleiben davon unberührt. „Ablehnen“ lässt alles, wie es war. Mit „Übernehmen & übersetzen“ wird der akzeptierte Text gespeichert und gleich in alle Sprachen übertragen.",
            "In einer Fremdsprache startet die Übersetzung in die anderen Sprachen erst, wenn Shopify das Speichern des angenommenen Textes bestätigt hat. Wird das Speichern abgelehnt oder nicht bestätigt, wird nichts übersetzt, und eine Meldung sagt es.",
          ],
        },
      ],
      tips: [
        "SEO-Titel und Meta-Beschreibung haben eigene Längenvorgaben. Die KI hält sich daran, und der Zeichenzähler unter dem Feld zeigt, wie Google den Text abschneiden würde.",
        "Ändern Sie nur den SEO-Titel oder nur die Meta-Beschreibung und kann die App die jeweils andere in diesem Moment nicht aus Shopify lesen, wird nichts gespeichert: Der Text bleibt im Feld stehen, und die App bittet Sie, es erneut zu versuchen. Im Bulk-Editor und bei der KI-Korrektur für mehrere Einträge wird dann nur dieser eine Eintrag bzw. diese eine Zelle nicht gespeichert.",
      ],
    },

    "ai-instructions": {
      title: "KI-Anweisungen und Stilvorgaben",
      summary: "So bringen Sie der KI Ihren Ton, Ihre Formate und Ihre Regeln pro Feld bei.",
      sections: [
        {
          heading: "Wo",
          paragraphs: ["Unter Einstellungen → KI-Anweisungen gibt es mehrere Ebenen:"],
          list: [
            "Schreibstil — Tonfall, Anrede, Satzlänge, Sprachvorlieben für alle generierten Texte.",
            "Formatierung — wie die Aktion „Formatieren“ Texte gestaltet.",
            "Übersetzung — Tonalität und Regeln für KI-Übersetzungen (z. B. formell oder informell).",
            "Pro Feld und Inhaltstyp — eine Beispiel-Ausgabe und detaillierte Regeln, etwa „Produktbeschreibung: drei Absätze, eine Aufzählung mit Materialangaben“.",
          ],
        },
        {
          heading: "Gute Anweisungen schreiben",
          paragraphs: [
            "Je konkreter, desto einheitlicher das Ergebnis. Ein kurzes, echtes Beispiel aus Ihrem Shop wirkt oft stärker als eine lange Liste von Regeln. Nennen Sie, was die KI vermeiden soll (etwa Superlative oder bestimmte Wörter), und in welcher Länge Sie das Ergebnis erwarten.",
          ],
        },
      ],
      tips: [
        "Änderungen an den Anweisungen gelten für neue Generierungen. Bestehende Texte ändern sich erst, wenn Sie sie erneut generieren oder verbessern.",
        "Wenn Sie festlegen wollen, dass ein Begriff nie oder immer gleich übersetzt wird, gehört das ins Glossar, nicht in die Anweisungen.",
      ],
    },

    "create-content": {
      title: "Neue Inhalte anlegen",
      summary:
        "Produkte, Kollektionen, Seiten, Artikel und Metaobjekte direkt in der App erstellen — auf Wunsch mit KI-Texten und gleich übersetzt.",
      sections: [
        {
          heading: "Der Erstellen-Dialog",
          paragraphs: [
            "In der Liste jedes Inhaltstyps öffnet „Neu“ einen Dialog mit den wichtigsten Feldern. Pflichtfelder sind mit einem roten Stern markiert. Weitere Felder klappen Sie bei Bedarf auf.",
          ],
        },
        {
          heading: "Mit KI ergänzen und übersetzen",
          paragraphs: [
            "Am Ende des Dialogs stehen zwei Schalter: „Den Rest mit KI schreiben“ füllt alle leer gelassenen Felder (zum Beispiel Beschreibung und SEO-Texte) auf Basis dessen, was Sie eingetragen haben. „Anschliessend übersetzen“ überträgt das Ergebnis in alle Sprachen. Haben Sie ein Bild angehängt und die Bildfreigabe eingeschaltet, kann die KI es für die Texte berücksichtigen.",
          ],
        },
        {
          heading: "Unveröffentlicht",
          paragraphs: [
            "Was die App anlegt, wird unveröffentlicht erstellt. Sie prüfen den Inhalt im Editor und schalten ihn sichtbar, wenn er fertig ist.",
          ],
        },
      ],
    },

    translating: {
      title: "Übersetzen im Editor",
      summary: "Ein Feld übersetzen, alles übersetzen, Sprachen auswählen — und was als „gespeichert“ gilt.",
      sections: [
        {
          heading: "Ein Feld oder alles",
          paragraphs: [
            "Wählen Sie oben eine Fremdsprache. Jedes Feld hat nun einen Übersetzen-Knopf, der den Text aus der Hauptsprache überträgt. In der Hauptsprache übersetzt der Weltkugel-Knopf ein Feld direkt in alle Sprachen; „Alles übersetzen“ in der Aktionsleiste übersetzt den ganzen Eintrag.",
            "Beide übersetzen den gespeicherten Text. Haben Sie in der Hauptsprache etwas geändert und noch nicht gespeichert — ein Feld, einen Alt-Text oder ein Metafeld —, bleiben sie gesperrt, bis Sie speichern; der Hinweis am Knopf sagt es. Sonst würde das spätere Speichern die eben geschriebenen Übersetzungen wieder entfernen.",
            "Mit Strg+Klick (Mac: Cmd+Klick) auf einen Sprach-Knopf nehmen Sie eine Sprache aus solchen Läufen heraus, etwa wenn Sie sie selbst übersetzen lassen.",
          ],
        },
        {
          heading: "Was übersetzt wird",
          paragraphs: [
            "Titel, Beschreibungen, SEO-Texte, Handles, Alt-Texte, Produktoptionen und ihre Werte, Metafelder, Metaobjekt-Felder, Menüs, Theme-Texte und Systemtexte. Welche zusätzlichen Produkt-Metafelder einbezogen werden, legen Sie unter Einstellungen → Metafields fest — dort lassen sich auch Felder anderer Apps aktivieren.",
          ],
        },
        {
          heading: "Gespeichert heisst bestätigt",
          paragraphs: [
            "Eine Übersetzung gilt erst als gespeichert, wenn Shopify sie zurückmeldet. Nimmt Shopify eine Übersetzung nicht an, sehen Sie das am betroffenen Feld — statt einer Erfolgsmeldung über etwas, das nie angekommen ist.",
            "Dasselbe gilt beim Leeren: Eine Übersetzung gilt erst als entfernt, wenn Shopify es bestätigt; sonst bleibt sie sichtbar, das Feld bleibt als geändert markiert, damit Sie erneut speichern können, und Sie werden darüber informiert. Bei Produktoptionen und Metafeldern wird eine von Shopify abgelehnte Sprache in der Aufgabe benannt, die dann „mit Fehlern abgeschlossen“ anzeigt.",
            "„Alles löschen“ in einer Fremdsprache entfernt bei einem Produkt auch die Übersetzungen seiner Optionsnamen, Optionswerte und Metafelder in dieser Sprache — ist ein Markt gewählt, nur die dieses Marktes. Bei einer Kollektion oder einem Artikel entfernt es außerdem die Übersetzung des Alt-Textes des Titelbilds (ohne gewählten Markt).",
            "Während „Alles übersetzen“ für eine Sprache noch läuft, können Sie in eine andere Sprache wechseln und dort weiterarbeiten oder „Alles löschen“ nutzen — das Ergebnis erscheint später nur in der Sprache, für die Sie es gestartet haben. „Alles löschen“ in derselben Sprache ist erst wieder möglich, wenn deren Übersetzung fertig ist; bis dahin erhalten Sie einen Hinweis. Läuft „Alles übersetzen“ für alle Sprachen, gilt das für jede Sprache. Umgekehrt lässt sich „Alles übersetzen“ nicht starten, solange ein gerade gesendetes Speichern oder Löschen derselben Sprache (oder der Hauptsprache) noch unterwegs ist — Sie erhalten einen Hinweis und starten es einen Moment später erneut; für „Alles übersetzen“ in alle Sprachen gilt das für jede Sprache. Speichern Sie mit dem Speichern-Button in einer Sprache, die gerade übersetzt wird, wartet die Speicherung auf das Ende der Übersetzung. KI- und Kopier-Buttons, die sofort speichern, sind in dieser Zeit gesperrt — in einer Fremdsprache nur, solange in genau diese Sprache übersetzt wird, in der Hauptsprache während jeder Übersetzung dieses Eintrags. Sie erhalten einen Hinweis; Übersetzen und Kopieren starten dann gar nicht erst. Wählen Sie bei einem Produkt eine Kategorie, wird der Produkttyp automatisch in die anderen Sprachen übersetzt; läuft für diesen Eintrag gerade eine Übersetzung oder Speicherung, wird das übersprungen und Sie erhalten einen Hinweis, dass Sie es später mit der Übersetzen-Schaltfläche des Feldes nachholen können. Ein KI-Vorschlag, den Sie übernehmen, oder ein KI-Ergebnis, das gerade eintrifft, landet als ungespeicherte Änderung im Feld — Sie speichern es nach der Übersetzung mit dem Speichern-Button.",
          ],
        },
      ],
      tips: [
        "Übersetzungen, die Sie selbst tippen, werden nie von der KI überschrieben. Die KI füllt nur, worum Sie sie bitten.",
      ],
    },

    glossary: {
      title: "Glossar",
      summary: "Legen Sie fest, welche Begriffe nie übersetzt werden und welche immer dieselbe Übersetzung bekommen.",
      sections: [
        {
          heading: "Wofür",
          paragraphs: [
            "Markennamen, Produktlinien und Fachbegriffe sollen in jeder Sprache stimmen. Im Glossar (Einstellungen → KI-Anweisungen → Glossar) tragen Sie einen Begriff in der Hauptsprache ein und bestimmen pro Sprache, ob er unverändert bleibt oder eine feste Übersetzung erhält.",
          ],
        },
        {
          heading: "Wann es greift",
          paragraphs: [
            "Das Glossar wird jeder KI-Übersetzung automatisch mitgegeben — im Editor, im Bulk-Editor und bei automatischen Übersetzungen. Beim Generieren neuer Texte in der Hauptsprache wirkt es nicht; dafür sind die KI-Anweisungen da.",
          ],
        },
      ],
      tips: [
        "Neue Glossar-Einträge gelten für neue Übersetzungen. Bereits übersetzte Texte ändern sich erst, wenn Sie sie erneut übersetzen.",
      ],
    },

    markets: {
      title: "Märkte und marktspezifische Übersetzungen",
      summary: "Deutsch für die Schweiz anders als für Deutschland: wie die App mit Shopify Markets umgeht.",
      sections: [
        {
          heading: "Zwei Ebenen",
          paragraphs: [
            "Shopify speichert pro Sprache eine globale Übersetzung. Mit Shopify Markets kann es zusätzlich für einen einzelnen Markt eine eigene Fassung geben, die dort Vorrang hat — etwa „Velo“ statt „Fahrrad“ für die Schweiz.",
            "In der App wählen Sie neben der Sprache auch den Markt. Ohne Markt bearbeiten Sie die globale Übersetzung; mit Markt die Abweichung für genau diesen Markt.",
          ],
        },
        {
          heading: "Was Sie wissen sollten",
          paragraphs: [],
          list: [
            "Nur aktive Märkte werden angeboten.",
            "Der URL-Handle kann nicht pro Markt abweichen — Shopify erlaubt pro Sprache nur einen.",
            "Ändert sich der Originaltext, wird auch eine Marktfassung entfernt, sobald die globale Übersetzung entfernt oder neu übersetzt wird. Neu übersetzt wird eine Marktfassung nie automatisch — sie ist Ihre eigene Formulierung.",
          ],
        },
      ],
    },

    "source-changes": {
      title: "Wenn sich der Originaltext ändert",
      summary:
        "Eine Übersetzung eines Textes, den es nicht mehr gibt, ist schlimmer als keine. Sie entscheiden, ob sie gelöscht oder neu übersetzt wird.",
      sections: [
        {
          heading: "Das Problem",
          paragraphs: [
            "Ändern Sie eine Produktbeschreibung, beschreibt die französische Fassung weiterhin das alte Produkt. Shopify markiert sie nur als „veraltet“ — im Shop bleibt sie sichtbar.",
          ],
        },
        {
          heading: "Ihre zwei Optionen",
          paragraphs: ["Das Löschen betrifft alle Sprachen Ihres Shops (auch noch unveröffentlichte) und gilt ebenso in der Massenbearbeitung — auch für Übersetzungen, die Sie direkt in Shopify oder mit einer anderen App angelegt haben. Bei einem Alt-Text, den Sie mit „Übernehmen & übersetzen“ übernehmen, werden Sprachen, die nicht neu übersetzt wurden, und Markt-Überschreibungen nach derselben Einstellung bereinigt.", "Unter Einstellungen → KI-Anweisungen → Übersetzungen:"],
          list: [
            "Übersetzungen löschen bei Änderung (Standard: an) — die veraltete Übersetzung wird entfernt. Der Shop zeigt in dieser Sprache dann den Originaltext, bis Sie neu übersetzen.",
            "Automatisch neu übersetzen (Max-Plan) — die KI übersetzt den neuen Text in alle veröffentlichten Sprachen, auch in solche, die dieses Feld bisher gar nicht hatten. Diese Option ersetzt das Löschen.",
          ],
        },
        {
          heading: "Auch bei Änderungen ausserhalb der App",
          paragraphs: [
            "Bearbeiten Sie Texte im Shopify-Admin, mit einer anderen App oder per Import, erkennt die App das: bei Produkten und Kollektionen sofort über Shopifys Benachrichtigungen, bei Seiten, Artikeln, Blogs, Richtlinien und Metaobjekt-Einträgen über eine tägliche Prüfung. Bei Navigationsmenüs, Theme-Texten, Shop-Filtern und den Meta-Texten Ihres Shops ist die tägliche Prüfung neu und noch nicht in jedem Shop erprobt; prüfen Sie dort nach einer Änderung im Shopify-Admin zur Sicherheit, ob die Übersetzungen nachgezogen wurden. Die Übersetzungen werden dann nach Ihrer Einstellung behandelt. Die tägliche Prüfung lässt aus, was nicht automatisch umgeschrieben werden darf: pro Sprache gewählte Bilder und Videos im Theme, Links, Shopifys eigene Systemtexte und Ihren Shop-Namen. Die allererste Prüfung merkt sich nur die aktuellen Texte und übersetzt nichts; Änderungen werden ab der zweiten Prüfung erkannt.",
            "Auch der Alt-Text eines Kollektionsbilds wird so erkannt: Ändern Sie ihn im Shopify-Admin, übersetzt die App ihn bei eingeschalteter automatischer Übersetzung in die Sprachen, in denen er noch fehlt, und übersetzt auch schon vorhandene Übersetzungen neu, sofern sie nicht inzwischen von jemand anderem geändert wurden. Beim Bild eines Artikels geschieht das, sobald Sie den Artikel in der App neu laden. Die erste Prüfung merkt sich nur den aktuellen Stand und übersetzt noch nichts; leeren Sie einen Alt-Text im Shopify-Admin, entfernt die App seine Übersetzungen, wenn das automatische Übersetzen oder das Löschen bei Änderung des Haupttexts eingeschaltet ist (sonst bleiben sie stehen).",
            "Automatische Übersetzungen laufen als Aufgabe im Hintergrund. Speichern Sie in der Zwischenzeit selbst eine Übersetzung, hat Ihre Fassung Vorrang.",
          ],
        },
      ],
    },

    "translated-handles": {
      title: "Übersetzte URLs und Weiterleitungen",
      summary:
        "Ein übersetzter Handle gibt jeder Sprache eine eigene Adresse. Die App legt bei jeder Änderung die nötige Weiterleitung an.",
      sections: [
        {
          heading: "Was ein Handle ist",
          paragraphs: [
            "Der Handle ist der Teil der URL nach /products/ oder /pages/. Übersetzt heisst er zum Beispiel auf Spanisch /es/products/caja-de-madera statt /es/products/holzbox. Das hilft beim Ranking in der jeweiligen Sprache.",
          ],
        },
        {
          heading: "Weiterleitungen",
          paragraphs: [
            "Ändern Sie einen Handle — im Original oder in einer Übersetzung —, führt die alte Adresse ins Leere. Die App legt deshalb automatisch eine 301-Weiterleitung von der alten auf die neue Adresse an, repariert dabei bestehende Weiterleitungsketten und entfernt eine Weiterleitung, wenn Sie zum alten Handle zurückkehren.",
          ],
        },
        {
          heading: "Automatisch neu übersetzen",
          paragraphs: [
            "Handles werden nur dann automatisch neu übersetzt, wenn Sie das zusätzlich ausdrücklich einschalten — eine URL zu ändern ist eine eigene Entscheidung. Auch dann wird ein Handle nur aufgefrischt, wo er schon übersetzt war, und nur, wo eine Weiterleitung möglich ist. Blog-Handles werden nie automatisch geändert, weil Weiterleitungen die Artikel darunter nicht abdecken können.",
          ],
        },
      ],
    },

    "theme-content": {
      title: "Theme-Texte übersetzen",
      summary: "Buttons, Beschriftungen, Abschnitte und Theme-Einstellungen — die Texte, die in Ihrem Theme stecken.",
      sections: [
        {
          heading: "Die Bereiche",
          paragraphs: ["Unter Inhalte → Theme finden Sie die Texte Ihres veröffentlichten Themes, aufgeteilt wie in Shopify:"],
          list: [
            "Standardinhalte — die Sprachdatei des Themes: „In den Warenkorb“, „Ausverkauft“, Formular-Beschriftungen.",
            "Abschnittsgruppen und statische Abschnitte — Kopfzeile, Fusszeile und feste Abschnitte.",
            "Vorlagen — die Abschnitte auf Produkt-, Kollektions- und anderen Seiten.",
            "Theme-Einstellungen — Texte, die in den Einstellungen des Themes stecken.",
            "App-Einbettungen — technische Inhalte, nur zur Ansicht.",
          ],
        },
        {
          heading: "Pro Theme und pro Markt",
          paragraphs: [
            "Theme-Übersetzungen gehören zu einem bestimmten Theme. Wechseln Sie das Theme, müssen die Texte des neuen Themes übersetzt werden. Wie bei allen anderen Inhalten können Sie zusätzlich marktspezifische Fassungen anlegen.",
          ],
        },
      ],
      tips: [
        "Ändern Sie einen Theme-Text in der Hauptsprache, werden seine Übersetzungen nach Ihrer Einstellung gelöscht oder neu übersetzt — genau wie bei Produkten.",
        "Bilder im Theme erscheinen als Bildvorschau. Pro Sprache und Markt können Sie ein anderes Bild wählen — siehe „Andere Bilder und Videos je Sprache“.",
        "Kommt derselbe Text im Theme an mehreren Stellen vor und kann die App nicht erkennen, welcher gemeint ist, bittet sie Sie, genau diesen im Theme-Editor von Shopify zu ändern.",
      ],
    },

    "images-per-language": {
      title: "Andere Bilder und Videos je Sprache",
      summary:
        "Zeigen Sie Kundinnen und Kunden in einer Sprache oder einem Markt ein anderes Bild — zum Beispiel ein Banner oder Produktfoto mit übersetzter Beschriftung.",
      sections: [
        {
          heading: "Wofür",
          paragraphs: [
            "Texte lassen sich übersetzen, Text in einem Bild nicht. Ein Banner mit „Sale“ oder ein Produktfoto mit deutscher Beschriftung sieht in jeder Sprache gleich aus. Mit „Bilder und Videos je Sprache“ legen Sie für eine Sprache — und auf Wunsch nur für einen bestimmten Markt — ein anderes Bild fest. Es ersetzt das Original 1:1; alle anderen Sprachen sehen weiterhin das Originalbild.",
          ],
        },
        {
          heading: "Theme-Bilder",
          paragraphs: [
            "Bilder in Ihrem Theme (zum Beispiel ein Banner auf der Startseite) finden Sie unter Inhalte → Theme bei den Texten des jeweiligen Abschnitts. Statt eines Textfeldes sehen Sie dort eine Vorschau des Bildes.",
            "Das Originalbild ändern Sie direkt hier: Wechseln Sie in die Hauptsprache, klicken Sie beim Bild auf „Anderes Bild wählen“ und wählen Sie eine Datei aus oder laden Sie eine hoch. Die Wahl gilt erst nach „Speichern“. Das Originalbild lässt sich nur ersetzen, nicht entfernen. Ersatzbilder, die Sie für andere Sprachen oder Märkte festgelegt haben, bleiben dabei bestehen — sie werden durch ein neues Original nicht gelöscht. Hat eine Sprache nur eine Kopie des bisherigen Originals, folgt sie dem neuen Original. Ein Bild, das im Theme an mehreren Stellen vorkommt, ändern Sie weiterhin im Theme-Editor von Shopify.",
            "Ob Ihr Theme das Bild der gewählten Sprache anzeigt, hängt vom Theme ab. Prüfen Sie nach dem Speichern Ihren Shop in dieser Sprache; manche Themes zeigen unter Umständen weiterhin das Originalbild.",
          ],
          steps: [
            "Oben die Sprache wählen — und, falls das Bild nur in einem Markt anders sein soll, den Markt.",
            "Beim Bild auf „Bild für diese Sprache wählen“ klicken und ein Bild aus Ihren Dateien wählen oder hochladen.",
            "Speichern. Mit „Originalbild verwenden“ nehmen Sie die Auswahl wieder zurück.",
          ],
        },
        {
          heading: "Produktbilder",
          paragraphs: [
            "Ein Ersatzbild legen Sie direkt in der Bildergalerie des Produkts fest — auch wenn der Bild-Manager ausgeschaltet ist. In der Hauptsprache gibt es dafür nichts Besonderes. Schalten Sie auf eine Fremdsprache (und, wenn Sie wollen, auf einen Markt) um und wählen Sie ein Bild in der Galerie an: In der Zeile mit den Schaltflächen der Auswahl erscheint zwischen „Verschieben“ und „Löschen“ der Button „Ersatzbild hochladen“. Ein Klick öffnet Ihre Dateien, dort wählen Sie ein Bild aus oder laden ein neues hoch; angeboten wird nur, was das Original ersetzen kann. Das gewählte Bild erscheint sofort in der Galerie an der Stelle des Originals, markiert mit einem kleinen runden Symbol in der linken oberen Ecke. Gespeichert wird es erst, wenn Sie oben auf „Speichern“ drücken; das Ergebnis meldet die Info-Box. „Verwerfen“ nimmt die Wahl zurück. Ein Klick auf das Symbol zeigt Ihnen das Original (das Symbol wird grau), ein weiterer Klick wieder das Ersatzbild. „Ersatzbild entfernen“ lässt wieder das Original gelten — auch das wird erst mit „Speichern“ übernommen. Nehmen Sie ein Bild mit denselben Proportionen wie das Original — der Shop behält den Rahmen des Originals, ein anderes Format wird sonst beschnitten oder lässt Lücken.",
            "Damit Ihr Shop die Ersatzbilder zeigt, aktivieren Sie einmalig die App-Einbettung „Media per language“ (solange sie noch aus ist, verlinkt die Meldung nach dem Speichern direkt dorthin). Ersetzt werden die Bilder in der Galerie der Produktseite (samt Vorschaubildern und Vollbildansicht). Nutzen Sie außerdem die App-Einbettungen „Open Graph / Twitter“ und „JSON-LD Structured Data“, werden auch das Hauptbild, das beim Teilen des Links erscheint, und die Bilder, die Suchmaschinen lesen, ersetzt.",
          ],
          list: [
            "Ein Ersatzbild für einen bestimmten Markt geht dem Ersatzbild für „Alle Märkte“ vor.",
            "Ihre Wahl gilt pro Sprache und Markt: Sie können in einer Sprache etwas wählen, zu einer anderen wechseln und am Ende alles mit einem Klick auf „Speichern“ übernehmen.",
            "Löschen Sie ein Bild in der App, werden auch alle seine Ersatzbilder (in jeder Sprache und jedem Markt) mit gelöscht.",
            "Im Bild-Manager zeigen auch die Variantengalerien das Ersatzbild an, und Sie können es dort ebenso festlegen: Wählen Sie das Bild in einer Variantengalerie an, erscheint dort derselbe Button. Es ist dasselbe Ersatzbild wie unter „Alle Bilder“ — was Sie an einer Stelle wählen, sehen Sie an beiden. Bilder, die nur in einer Variantengalerie liegen (nicht unter „Alle Bilder“), und YouTube- oder Vimeo-Links einer Variantengalerie lassen sich noch nicht ersetzen, 3D-Modelle gar nicht; der Button ist dort ausgegraut und nennt den Grund.",
            "Enthält Ihr Tarif keine Ersatzbilder und -videos (mehr), zum Beispiel nach einem Tarifwechsel, zeigt Ihr Shop vorhandene Ersatzdateien weiterhin an. Sie sehen sie in der Galerie und können sie dort entfernen; neue Ersatzdateien lassen sich dann nicht mehr festlegen. Bei einem hochgeladenen Video kann Shopify einige Minuten zum Verarbeiten brauchen; die Datei liegt dann schon in Ihren Dateien und lässt sich von dort auswählen.",
            "Gibt es Ersatzbilder, die zu nichts mehr gehören (zum Beispiel zu einem Markt oder einer Sprache, die es im Shop nicht mehr gibt), erscheint unter der Galerie eine Warnung, in der Sie sie entfernen können. Wandeln Sie ein Bild in WebP um, werden die Ersatzbilder des alten Bildes automatisch auf die neue Datei übertragen; nur wenn das nicht gelingt, erscheinen sie in dieser Warnung und müssen neu gesetzt werden. Ungespeicherte Ersatzbilder aus einer Fremdsprache bleiben beim Wechsel in die Hauptsprache erhalten; eine Zeile unter der Galerie nennt die Sprachen, in denen noch etwas auf „Speichern“ wartet.",
          ],
        },
        {
          heading: "Videos",
          paragraphs: [
            "Auf demselben Weg ersetzen Sie auch die Videos eines Produkts pro Sprache und Markt — zum Beispiel durch eine vertonte Fassung. Ein in Shopify hochgeladenes Video ersetzen Sie durch ein anderes hochgeladenes Video (aus Ihren Dateien oder neu hochgeladen), ein YouTube- oder Vimeo-Video durch einen anderen YouTube- oder Vimeo-Link. Haben Sie ein Video angewählt, heißt der Button entsprechend „Ersatzvideo hochladen“ beziehungsweise „Ersatzlink eingeben“. Ein Bild lässt sich nicht durch ein Video ersetzen und umgekehrt; 3D-Modelle werden nicht ersetzt.",
            "Neu hochgeladene Videos verarbeitet Shopify einige Minuten lang. Erscheint ein Hinweis dazu, wählen Sie das Video kurz danach aus Ihren Dateien. Auch bei Videos gilt: Wahl und Entfernen werden erst mit „Speichern“ übernommen.",
            "Videos in den Theme-Einstellungen (zum Beispiel ein Video-Abschnitt auf der Startseite) tragen Sie pro Sprache als anderen Link ein; die KI verändert sie nicht.",
          ],
        },
        {
          heading: "Was nicht ersetzt wird",
          paragraphs: [
            "Produktkacheln in Kollektionen, der Warenkorb sowie Feeds für Google Shopping, die Shop-App und andere Verkaufskanäle zeigen weiterhin das Original. Bei Videos bleibt die Beschreibung des Videos für Suchmaschinen beim Original. Für Kollektions- und Blogbilder gibt es diese Funktion noch nicht.",
          ],
        },
      ],
      tips: [
        "Die KI übersetzt oder verändert keine Bilder. Bei Theme-Bildern bieten die Übersetzen-Knöpfe deshalb nichts an — ein Bild behalten Sie, bis Sie ein anderes wählen.",
        "Ein Bild, das in einer Sprache gleich bleiben soll, zählt nicht als fehlende Übersetzung.",
        "Andere Bilder und Videos je Sprache sind in den Plänen Pro und Max enthalten.",
      ],
    },

    "direct-translations": {
      title: "Direktübersetzungen für Texte anderer Apps",
      summary:
        "Bewertungs-Widgets, Badges, Page-Builder: Texte, die Shopifys Übersetzungen nicht erreichen, übersetzen Sie hier.",
      sections: [
        {
          heading: "Wofür",
          paragraphs: [
            "Viele Apps schreiben ihre Texte direkt in die Storefront, ohne sie Shopify zur Übersetzung anzubieten. Sie erscheinen deshalb in jeder Sprache gleich. Direktübersetzungen fangen diese Texte ein und ersetzen sie im Browser des Besuchers durch Ihre Übersetzung.",
          ],
        },
        {
          heading: "So geht's",
          paragraphs: [],
          steps: [
            "Die App-Einbettung „Direktübersetzungen“ im Theme-Editor einschalten.",
            "Unter Inhalte → Direktübersetzungen das Einsammeln einschalten und speichern.",
            "Die Storefront besuchen — die gefundenen Texte erscheinen danach in der Liste.",
            "Texte übersetzen, einzeln oder per KI, und speichern.",
          ],
        },
        {
          heading: "Texte per Klick erfassen",
          paragraphs: [
            "Statt Texte abzutippen, können Sie sie im Theme-Editor anklicken. Klicken Sie dazu unter Inhalte → Direktübersetzungen auf „Erfassungsmodus öffnen“. Der Theme-Editor öffnet sich, und ein Klick auf einen Text in der Vorschau übernimmt ihn in die Liste — auf Wunsch gleich in alle Sprachen übersetzt.",
            "Der Erfassungsmodus gilt 2 Stunden und endet, wenn Sie den Theme-Editor schließen; danach öffnen Sie ihn in der App erneut. Fragt das Erfassungsfenster im Theme-Editor nach einem Code, kopieren Sie ihn in der App mit „Erfassungscode anzeigen“ und fügen Sie ihn dort ein — das funktioniert immer, auch wenn sich der Erfassungsmodus beim Öffnen nicht von selbst einschaltet. Geben Sie diesen Code nicht weiter. Besucher Ihres Shops sehen vom Erfassungsmodus nichts.",
          ],
        },
      ],
      tips: [
        "Anders als sonst werden hier auch Texte in der Hauptsprache angeboten: Ein Text einer anderen App kann in einer beliebigen Sprache vorliegen.",
      ],
    },

    menus: {
      title: "Menüs bearbeiten und übersetzen",
      summary: "Umbenennen, umsortieren, verschachteln und neu verlinken — ohne dass Übersetzungen verloren gehen.",
      sections: [
        {
          heading: "Ein vollständiger Menü-Editor",
          paragraphs: [
            "Unter Inhalte → Menüs bearbeiten Sie Ihre Navigation als Baum: Einträge hinzufügen, löschen, umbenennen, per Ziehen verschieben und bis zu drei Ebenen tief verschachteln. Das Ziel eines Eintrags wählen Sie aus Produkten, Kollektionen, Seiten, Blogs, Artikeln, Richtlinien, Metaobjekten oder als freie URL.",
          ],
        },
        {
          heading: "Übersetzungen bleiben erhalten",
          paragraphs: [
            "Verschieben Sie in Shopify einen Menüpunkt unter einen anderen Elterneintrag, gehen seine Übersetzungen verloren. Die App sichert sie vor dem Speichern und stellt sie danach wieder her — auch für alle Unterpunkte und für marktspezifische Fassungen.",
          ],
        },
        {
          heading: "Vorsicht bei gleichzeitigen Änderungen",
          paragraphs: [
            "Shopify speichert ein Menü immer als Ganzes. Hat jemand das Menü in der Zwischenzeit anderswo geändert, verweigert die App das Speichern und sagt Ihnen, was sich geändert hat — statt die fremde Änderung stillschweigend zu überschreiben.",
          ],
        },
      ],
    },

    metaobjects: {
      title: "Metaobjekte",
      summary: "Einträge anlegen, bearbeiten, übersetzen und löschen — Feld für Feld.",
      sections: [
        {
          heading: "Einträge bearbeiten",
          paragraphs: [
            "Unter Inhalte → Metaobjekte sehen Sie Ihre Metaobjekt-Typen und deren Einträge. Jeder Eintrag erscheint als Karte mit all seinen Feldern; Textfelder lassen sich bearbeiten, mit KI füllen und übersetzen, Farben und Dateien auswählen.",
          ],
        },
        {
          heading: "Neue Einträge und Taxonomie",
          paragraphs: [
            "Neue Einträge legen Sie über den Erstellen-Dialog an. Felder, die auf Shopifys Produkt-Taxonomie verweisen (etwa Farbe oder Muster), wählen Sie aus der Liste der erlaubten Werte.",
          ],
        },
        {
          heading: "Löschen",
          paragraphs: [
            "Vor dem Löschen zeigt die App, wie viele Produkte einen Eintrag verwenden. Wird ein Eintrag noch verwendet, lehnt Shopify das Löschen ab. Ganze Metaobjekt-Typen lassen sich ebenfalls löschen — Shopify entfernt dabei alle Einträge des Typs mit.",
          ],
        },
      ],
      tips: [
        "Welche Felder übersetzbar sind, bestimmt Shopify. Farben, Dateien und Taxonomie-Werte gibt es nur einmal pro Shop, nicht pro Sprache.",
      ],
    },

    "bulk-editor": {
      title: "Der Bulk-Editor",
      summary:
        "Eine Tabelle über den ganzen Shop: filtern, hunderte Zellen ändern und nur das speichern, was Sie angefasst haben.",
      sections: [
        {
          heading: "Was drin ist",
          paragraphs: [
            "Der Bulk-Editor (Bereich „Bulk“) zeigt Produkte, Varianten, Kollektionen, Artikel, Seiten, Blogs, Richtlinien, Metaobjekte und Bilder als Zeilen. Welche Spalten Sie sehen — Titel, SEO-Texte, Handles, Metafelder, Optionen, Alt-Texte, Preise, Merchandising-Angaben —, wählen Sie selbst, auch in mehreren Sprachen nebeneinander.",
          ],
        },
        {
          heading: "Bearbeiten",
          paragraphs: [
            "Filtern Sie auf die Zeilen, die Sie interessieren, und tippen Sie direkt in die Zellen. Rechteckige Bereiche können Sie wie in einer Tabellenkalkulation einfügen. Geänderte Zellen sind markiert, und Sie können Schritte rückgängig machen.",
          ],
        },
        {
          heading: "Speichern",
          paragraphs: [
            "Gespeichert werden nur die geänderten Zellen. Lehnt Shopify einen Wert ab, wird genau diese Zelle als fehlgeschlagen markiert — alle anderen Änderungen gehen trotzdem durch. Sehr grosse Speichervorgänge laufen als Aufgabe im Hintergrund.",
            "Auswahlfelder (etwa Status oder Steuerpflicht) akzeptieren nur ihre erlaubten Werte. Ein eingefügter Wert wie „Ja“ in einer Statusspalte wird abgelehnt und benannt, statt etwas Falsches zu schreiben.",
          ],
        },
      ],
      tips: [
        "Zellen, die ein Auswahlwerkzeug brauchen (etwa die Produktkategorie oder Kollektionsmitgliedschaften), sind im Bulk-Editor nur lesbar. Der Tooltip führt Sie zum Einzel-Editor.",
      ],
    },

    "bulk-csv": {
      title: "CSV-Export und -Import",
      summary: "Den Katalog als Tabelle herunterladen, extern bearbeiten und wieder einspielen.",
      sections: [
        {
          heading: "Export",
          paragraphs: [
            "Der Export schreibt die aktuelle Auswahl und Spalten des Bulk-Editors in eine CSV-Datei — alle Seiten der Filterung, nicht nur die sichtbare. Sie eignet sich für Excel, Numbers oder Google Sheets.",
          ],
        },
        {
          heading: "Import",
          paragraphs: [
            "Beim Import lädt die App Ihre Datei, vergleicht sie mit dem aktuellen Stand und zeigt nur die Zellen, die sich unterscheiden. Sie prüfen die Änderungen im Editor und speichern sie wie jede andere Bearbeitung — mit denselben Prüfungen pro Zelle.",
          ],
        },
      ],
      tips: [
        "Die erste Spalte enthält die Kennung jeder Zeile. Lassen Sie sie unverändert, sonst kann die App eine Zeile nicht mehr zuordnen.",
      ],
    },

    "bulk-translate": {
      title: "Fehlende Übersetzungen ergänzen",
      summary: "Über die aktuelle Filterung hinweg alles übersetzen, was in einer Sprache noch leer ist.",
      sections: [
        {
          heading: "So geht's",
          paragraphs: [],
          steps: [
            "Im Bulk-Editor die Zeilen filtern, die Sie übersetzen möchten.",
            "„Fehlende Übersetzungen ergänzen“ öffnen.",
            "Oben die Zielsprachen wählen und in der Liste Einträge oder einzelne Felder ab- oder anwählen.",
            "Auf „Übersetzen & speichern“ klicken und im Fenster die geschätzten Kosten prüfen, dann „Jetzt starten“ — die Übersetzung läuft als Aufgabe im Hintergrund. Wird Ihnen die Wahl „Günstiger, Ergebnis bis zu 24 Stunden“ angeboten, können Sie stattdessen diese wählen (siehe unten).",
          ],
        },
        {
          heading: "Was dabei passiert",
          paragraphs: [
            "Es werden ausschliesslich leere Übersetzungen gefüllt; eine bestehende Übersetzung wird nie überschrieben. Die App prüft vor dem Schreiben erneut, was wirklich fehlt. Übersetzte Handles sind optional und werden in eine gültige URL-Form gebracht; sie werden auch mit den bereits vorhandenen übersetzten Handles abgeglichen, damit keine URL doppelt vergeben wird.",
            "Vor dem Start zeigt ein Fenster, was der Lauf voraussichtlich kostet: die Zahl der Übersetzungen, der KI-Anfragen und der ungefähren Textmenge sowie die geschätzten Kosten in Euro. Die Schätzung ist bewusst eher hoch angesetzt; abgerechnet wird, was tatsächlich verbraucht wird. Nutzen Sie Ihren eigenen KI-Schlüssel, stellt Ihr Anbieter die Kosten direkt in Rechnung. Nutzen Sie die in der App enthaltene KI, sehen Sie zusätzlich, welcher Anteil Ihres verbleibenden Budgets damit verbraucht würde; reicht es nicht, hält der Lauf an, sobald das Budget aufgebraucht ist, und was bis dahin übersetzt wurde, bleibt gespeichert. Bei manchen Anbietern lassen sich die Kosten nicht in Euro schätzen, dann steht dort „nicht schätzbar“. Ist keine Schätzung möglich, können Sie trotzdem starten. Fehlt der KI-Schlüssel, nennt das Fenster den Grund, und der Lauf lässt sich nicht starten.",
            "Die Übersetzungen werden schon während des Laufs in Etappen gespeichert, nicht erst am Ende. Hat sich der Originaltext eines Eintrags inzwischen geändert, wird er übersprungen, damit nie die Übersetzung eines alten Textes gespeichert wird; ebenso, wenn eine Sprache inzwischen schon eine Übersetzung hat. Auch ein Eintrag, der inzwischen gelöscht wurde oder dessen Originaltext leer ist, wird übersprungen. Alles steht im Ergebnis als „übersprungen“ und ist kein Fehler: Ist der Eintrag neu geladen bzw. synchronisiert, starten Sie den Lauf erneut, dann werden die Einträge mit geändertem Text mit dem aktuellen Text ergänzt.",
            "Im Reiter „Aufgaben“ können Sie einen laufenden Lauf abbrechen. Er hört dann bei der nächsten Gelegenheit auf; was bis dahin gespeichert wurde, bleibt gespeichert, und es läuft immer nur ein Lauf pro Shop.",
            "Wird die App während des Laufs neu gestartet (zum Beispiel bei einem Update), wird der Lauf nach kurzer Zeit als unterbrochen markiert; im Reiter „Aufgaben“ steht dann eine Warnung, und solange Sie die Seite offen haben, sehen Sie sie auch dort. Was bereits in Etappen gespeichert war, bleibt erhalten; nur die zuletzt übersetzte, noch nicht gespeicherte Etappe fehlt. Starten Sie „Fehlende Übersetzungen ergänzen“ einfach erneut, es werden nur noch fehlende Übersetzungen gefüllt.",
          ],
        },
        {
          heading: "Günstiger, Ergebnis bis zu 24 Stunden",
          paragraphs: [
            "Nutzen Sie Claude (Anthropic) — mit Ihrem eigenen KI-Schlüssel oder mit der in der App enthaltenen KI —, bietet das Fenster vor dem Start eine Wahl: „Sofort“ (voreingestellt) oder „Günstiger, Ergebnis bis zu 24 Stunden“. Im günstigeren Modus arbeitet der Anbieter die Übersetzungen mit Wartezeit ab und berechnet dafür weniger; beide Preise stehen im Fenster. Bei anderen Anbietern, beim kostenlosen KI-Guthaben zum Ausprobieren und wenn Ihr verbleibendes KI-Budget für den ganzen Lauf im Voraus nicht reicht, steht die Wahl nicht zur Verfügung.",
            "Nach dem Start steht der Lauf im Reiter „Aufgaben“ als „Wartet auf die KI (bis zu 24 Stunden)“. Sie können die Seite verlassen und die App schliessen; auch ein Neustart der App schadet nicht. Sobald die Ergebnisse da sind, werden sie mit denselben Regeln eingetragen wie im Modus „Sofort“: Es werden nur leere Übersetzungen gefüllt, und was inzwischen von Hand ausgefüllt wurde oder dessen Originaltext sich geändert hat, wird übersprungen und im Ergebnis gezählt.",
            "Den wartenden Lauf können Sie im Reiter „Aufgaben“ jederzeit abbrechen; was der Anbieter bis dahin schon fertig hatte, wird noch eingetragen und berechnet. Einträge, die der Anbieter nicht oder fehlerhaft geliefert hat, bleiben leer und stehen im Ergebnis; ein erneuter Lauf füllt sie. Antwortet der KI-Anbieter zwischendurch nicht, versucht die App es bis zu 48 Stunden lang weiter und trägt die Ergebnisse ein, sobald der Anbieter wieder antwortet; in dieser Zeit lässt sich kein neuer Lauf starten. Antwortet der Anbieter auch nach diesen 48 Stunden nicht, endet der Lauf, und es kann vorsichtshalber bis zum reservierten Höchstbetrag berechnet werden. Liefert der Anbieter innerhalb seiner Frist gar nichts, wird der Lauf als fehlgeschlagen markiert, es wird nichts geschrieben, und nichts wird automatisch erneut gestartet. Einige Übersetzungen (zum Beispiel die Produktart oder sehr lange Texte) werden im günstigeren Modus nicht gestartet; sie stehen im Ergebnis und lassen sich in einem Lauf im Modus „Sofort“ ergänzen.",
            "Ziehen Sie während des Wartens Ihre Zustimmung zur KI-Verarbeitung zurück, wird der Lauf sofort abgebrochen und nichts mehr eingetragen. Berechnet wird der geschätzte Höchstbetrag für die Anfragen, die der Anbieter bis dahin bereits bearbeitet hat; ist nichts bearbeitet worden, wird nichts berechnet. Nur wenn sich nicht feststellen lässt, was bearbeitet wurde, wird der bei der Einreichung reservierte Höchstbetrag berechnet.",
            "Bestätigt der KI-Anbieter nach dem Start nicht, ob er den Auftrag angenommen hat, kann der Lauf bis zu 48 Stunden als wartend stehen bleiben; in dieser Zeit lässt sich kein neuer Lauf starten. Ist der Auftrag beim Anbieter nicht auffindbar, endet der Lauf als nicht bestätigt, und es kann vorsichtshalber der geschätzte Höchstbetrag berechnet werden.",
          ],
        },
      ],
    },

    "image-manager": {
      title: "Der Image Variant Manager",
      summary:
        "Jeder Variante ihre eigenen Bilder: Galerien pro Variante zusammenstellen, sortieren und im Shop anzeigen.",
      sections: [
        {
          heading: "Worum es geht",
          paragraphs: [
            "Shopify kennt pro Variante nur ein Bild. Der Image Variant Manager gibt jeder Variante eine eigene Galerie — wählt eine Kundin „Rot“, sieht sie nur die roten Bilder. Er ersetzt auf der Produktseite in der App die Standard-Bildverwaltung.",
          ],
        },
        {
          heading: "Galerien zusammenstellen",
          paragraphs: [
            "Auf der Produktseite sehen Sie zunächst nur eine Vorschau Ihrer Produktbilder. Ein Klick auf „Alle anzeigen“ (oder auf die Bilder) öffnet den gesamten Image Variant Manager: Er nimmt den ganzen Bearbeitungsbereich ein, alle anderen Felder sind dabei ausgeblendet, und Sie scrollen die Seite ganz normal. Mit „Zurück zum Produkt“ kehren Sie an die Stelle zurück, an der Sie waren; Ihre getippten Texte, ungespeicherte Bildänderungen und laufende Speichervorgänge bleiben dabei erhalten — Schließen ist kein Verwerfen. Die Produktliste, die Sprach- und Marktauswahl und die Speichern-Leiste bleiben sichtbar, und beim Wechsel zu einem anderen Produkt bleibt die Bildverwaltung geöffnet. Im Manager liegt die Produktgalerie oben, darunter eine Galerie pro Variante. Ein Klick auf die Überschrift der Produktgalerie klappt sie zu — wie bei den Variantengalerien —, damit Sie die Varianten ohne langes Scrollen erreichen; sie bleibt nach dem Speichern zugeklappt, ist beim nächsten Produkt wieder offen, und eine darin getroffene Auswahl bleibt erhalten — solange die Galerie zugeklappt ist, klappt „Löschen“ sie aber zuerst auf, damit Sie sehen, was gelöscht wird, und die Auswahl zählt nicht für die Massen-Alt-Text-Aktionen und die WebP-Umwandlung (der erste Klick auf diese Schaltfläche klappt die Galerie nur auf). Bilder ziehen Sie aus der Produktgalerie oder Ihrer Shopify-Dateibibliothek in eine Variante, sortieren sie per Ziehen und kopieren oder verschieben sie zwischen Varianten. Auch Videos, YouTube-/Vimeo-Links und 3D-Modelle sind möglich. Sobald Sie ein Bild auswählen — in der Produktgalerie oder in einer Variantengalerie —, bleibt beim Scrollen eine Leiste am unteren Bildschirmrand stehen: Sie zeigt den Alt-Text des ausgewählten Bildes (mit den KI-Schaltflächen) und die Aktionen für die Auswahl (Kopieren, Verschieben, Löschen, Aus der Variante entfernen, Auswahl aufheben), sodass Sie nie bis ans Ende einer langen Galerie scrollen müssen. Bei mehreren ausgewählten Bildern zeigt sie nur die Aktionen; auf dem Handy erscheinen die Aktionen als kleine Symbole.",
            "Klickt man sehr schnell durch mehrere Produkte, kann es sein, dass die Varianten eines Produkts kurz nicht geladen werden. Die App versucht es dann von selbst noch einige Male, und ein Hinweis bietet „Erneut versuchen“ an; Sie müssen das Produkt nicht verlassen. Solange die Varianten fehlen, speichert oder löscht die App nichts für sie: Ein Speichern mit zugewiesenen Bulk-Bildern und das Löschen von Produktbildern werden mit einer Meldung abgelehnt, statt etwas Falsches zu schreiben. Dasselbe gilt, solange die Varianten nach dem Speichern neu gelesen werden: Die Variantengalerien lassen sich dann kurz nicht ändern, und Ziehen, Ablegen oder Hinzufügen in sie wird mit einer Meldung abgelehnt.",
            "Nach dem Speichern bleiben geöffnete Variantengalerien geöffnet, und die Ansicht („Alle“ oder „Nicht zugewiesen“) sowie Ihre Auswahl bleiben, wie sie waren; die Bilder werden im Hintergrund neu geladen. Erst beim Wechsel zu einem anderen Produkt beginnt die Ansicht neu.",
            "Hat die Ziel-Variante ein Bild schon (in ihrer Galerie oder als Hauptbild), lehnt die App das Verschieben oder Kopieren ab, nennt in der Info-Box die Variante und ändert nichts — das Bild bleibt, wo es war. Das gilt auch für dieselbe Datei, die unter zwei Namen vorliegt, sofern die App sie als gleiche Datei erkennen kann. Bei der Auswahl aus der Bibliothek für eine Variante gilt dasselbe: Ein Bild, das die Variante schon hat, wird nicht hinzugefügt und im Hinweis genannt, alles andere, das Sie ausgewählt haben, wird hinzugefügt.",
          ],
        },
        {
          heading: "Das Hauptbild",
          paragraphs: [
            "Das erste Bild jeder Variante ist ihr Hauptbild, mit goldenem Rand markiert. Um ein anderes Bild zum Hauptbild zu machen, ziehen Sie es an die erste Stelle der eigenen Galerie dieser Variante; das bisherige Hauptbild rückt an die zweite Stelle und bleibt in der Galerie. Ziehen Sie das Hauptbild von der ersten Stelle weg, übernimmt das nächste Bild. Die Produktgalerie umzusortieren, Bilder hinzuzufügen oder zu kopieren ändert das Hauptbild einer Variante nie.",
            "Nur ein Bild kann Hauptbild sein: Ein Video, ein YouTube/Vimeo-Link, ein 3D-Modell oder ein noch nicht gespeichertes Bild an die erste Stelle zu ziehen, wird mit einer Meldung abgelehnt, und das einzige Bild einer Variante lässt sich nicht von der ersten Stelle wegziehen. Löschen Sie das Hauptbild oder schieben Sie es in die Produktgalerie, rückt das nächste Bild der eigenen Galerie dieser Variante automatisch an seine Stelle; nur eine Variante ohne weiteres eigenes Bild bleibt ohne Hauptbild. Sobald Sie die Galerie einer Variante ganz ohne Bild ändern, wird ihr erstes eigenes Bild als Hauptbild gezeigt, und beim Speichern wird es zum Hauptbild. Ein Bild aus Ihrer Dateibibliothek wird dem Produkt hinzugefügt, wenn es zum Hauptbild wird. Bleibt bei einer Variante mit Hauptbild kein weiteres Galeriebild übrig (etwa weil Sie das letzte entfernt oder das Hauptbild gelöscht haben und nur ein Bild nachrückt), zeigt Ihr Shop bei dieser Variante nur noch ihr Hauptbild und nicht mehr alle Produktbilder. Das gilt nur für Produkte mit mehr als einer Variante und sobald Variant-Galerie (App-Embed) in Ihrem Theme aktiviert ist; bei einem Produkt mit nur einer Variante zeigt der Shop weiterhin alle Produktbilder.",
            "Um ein Bild aus einer Variante in die Produktgalerie zu verschieben, halten Sie Strg (Mac: Cmd) gedrückt und legen es auf einer Bildkachel der Produktgalerie ab; ohne Strg passiert nichts. Ziehen Sie das Hauptbild einer Variante auf eine andere Variante, wird es verschoben: Es erscheint an der Stelle, auf die Sie es ablegen, und bei der ersten Variante wird ihr erstes eigenes Bild zum Hauptbild (hat sie kein weiteres Bild, bleibt sie ohne Hauptbild). Legen Sie es auf die erste Stelle der anderen Variante, wird es dort zum Hauptbild und das bisherige Hauptbild rückt in deren Galerie. Beide Varianten werden dabei gemeinsam gespeichert oder gar nicht: Hat sich eine der beiden inzwischen anderswo geändert, bleibt das Bild bei beiden unverändert. Halten Sie Strg (Mac: Cmd) gedrückt, wird das Hauptbild stattdessen kopiert und bleibt auch bei der ersten Variante Hauptbild. Hat die Ziel-Variante selbst noch eine ungespeicherte Hauptbild-Änderung, oder ist eine der beiden schon an einer anderen anstehenden Verschiebung beteiligt, speichern Sie zuerst. Solange eine Verschiebung noch nicht gespeichert ist, lassen sich das Hauptbild dieser beiden Varianten und das verschobene Bild nicht anderweitig ändern oder entfernen: Speichern Sie zuerst. Ziehen Sie das verschobene Bild vor dem Speichern zurück auf die erste Variante, nehmen Sie die Verschiebung damit zurück.",
          ],
        },
        {
          heading: "Im Shop anzeigen",
          paragraphs: [
            "Damit Besucher die Varianten-Galerien sehen, schalten Sie die App-Einbettung „Varianten-Galerie“ im Theme-Editor ein. Sie übernimmt die Einstellungen Ihrer Theme-Galerie. Erscheinen zwei Galerien übereinander, tragen Sie in der Einbettung den CSS-Selektor der Galerie Ihres Themes ein.",
            "In einer Fremdsprache nimmt die Varianten-Galerie im Shop für ein Bild bevorzugt den übersetzten Alt-Text aus den Produktbildern, sofern er dort verfügbar ist; sonst bleibt der bisherige Alt-Text. Für das Hauptbild einer Variante wird nach Möglichkeit sein eigener Alt-Text verwendet, sonst der Titel der Variante. Bilder, die nur in Ihrer Dateibibliothek liegen, zeigen weiterhin den Alt-Text Ihrer Hauptsprache.",
            "Die Reihenfolge der Bilder im Shop soll Ihrer Anordnung im Bildmanager entsprechen; Links und 3D-Modelle sollen an ihrer Position zwischen den Bildern erscheinen. Das hängt auch von Ihrem Theme ab, schauen Sie nach einer Änderung kurz in Ihrem Shop nach.",
          ],
        },
      ],
      tips: ["Der Image Variant Manager, Bulk-Upload und WebP-Konvertierung sind ab dem Pro-Plan enthalten."],
    },

    "image-bulk-upload": {
      title: "Bulk-Upload mit Dateinamen-Zuordnung",
      summary: "Alle Bilder eines Produkts auf einmal hochladen — der Dateiname entscheidet, zu welcher Variante jedes gehört.",
      sections: [
        {
          heading: "Das Namensschema",
          paragraphs: [
            "Benennen Sie die Dateien nach dem Muster Produktname_Variante1_Variante2_Kennung.jpg, zum Beispiel shirt_rot_M_01.jpg. Die Teile zwischen dem ersten und dem letzten Unterstrich sind die Optionswerte der Variante; der letzte Teil unterscheidet mehrere Bilder derselben Variante.",
          ],
        },
        {
          heading: "Hochladen",
          paragraphs: [],
          steps: [
            "Im Image Variant Manager den Bulk-Upload öffnen.",
            "Alle Dateien auf einmal hineinziehen.",
            "Die vorgeschlagene Zuordnung prüfen — nicht erkannte Dateien werden markiert.",
            "Speichern. Die Bilder werden hochgeladen und den Varianten-Galerien zugeordnet.",
          ],
        },
      ],
      tips: ["Lässt sich eine Datei nicht hochladen, wird sie in einer Meldung genannt und nicht hinzugefügt — laden Sie sie danach erneut hoch.", 
        "Die Zuordnung passiert beim Hochladen. Spätere Umbenennungen der Dateien ändern an der Zuordnung nichts.",
      ],
    },

    "alt-texts": {
      title: "Alt-Texte",
      summary: "Bildbeschreibungen für Google und Screenreader — generiert, per Vorlage oder von Hand, und übersetzt.",
      sections: [
        {
          heading: "Wo Alt-Texte stehen",
          paragraphs: [
            "Alt-Texte bearbeiten Sie am Bild im Image Variant Manager, im Editor bei Kollektions- und Artikelbildern, und gesammelt im Bulk-Editor, wo jede Zeile der Zeilenart „Bilder“ ein Bild ist — Produktbilder ebenso wie Bilder aus Ihrer Dateibibliothek.",
            "Ein Alt-Text, den Sie im Image Variant Manager tippen, wird nicht gespeichert, wenn Sie das Feld verlassen: Er bleibt ein Entwurf, bis Sie oben auf „Speichern“ drücken — wie jede andere Änderung auf der Seite. „Verwerfen“ nimmt ihn zurück. Gelingt das Speichern bei einem Bild nicht, nennt die Info-Box den Grund, Ihr Text bleibt im Feld stehen und wird beim nächsten „Speichern“ erneut gesendet. Haben Sie einem Bild, das Sie gerade erst hinzugefügt haben, schon einen Alt-Text gegeben, speichert dasselbe „Speichern“ ihn mit, sobald Shopify das Bild angelegt hat. Wechseln Sie mit ungespeicherten Alt-Texten die Sprache, den Markt oder das Produkt, fragt die App zuerst nach; wird ein Alt-Text, den Sie mit einem KI-Knopf übernommen oder übersetzt haben, gerade noch gespeichert, wechselt die App nicht, sondern bittet Sie, einen Moment zu warten und dann erneut zu wechseln. Alt-Texte, die Sie mit „Speichern“ abgeschickt haben, halten einen Wechsel nicht auf — sie werden für das Produkt, die Sprache und den Markt fertig gespeichert, für die Sie sie abgeschickt haben. In der Hauptsprache gelten die Alt-Texte für alle Märkte, deshalb fragt ein Marktwechsel dort nicht nach. Löschen Sie ein Bild, geht sein ungespeicherter Alt-Text mit. Ein YouTube-/Vimeo-Link oder ein 3D-Modell, das einer Variante hinzugefügt wurde, hat keinen Alt-Text — das Feld sagt das stattdessen.",
          ],
        },
        {
          heading: "Mit KI",
          paragraphs: [
            "Die KI schreibt einen Alt-Text pro Bild und zeigt ihn als Vorschlag unter dem Alt-Text-Feld — genau wie bei jedem anderen Feld. Gespeichert ist damit noch nichts: „Übernehmen“ speichert diesen einen Alt-Text sofort für das Bild, „Übernehmen & Übersetzen“ (nur in der Hauptsprache) speichert ihn und übersetzt ihn danach in alle anderen Sprachen — die Übersetzung startet erst, wenn das Speichern geklappt hat —, und „Ablehnen“ verwirft den Vorschlag. Der Vorschlag gehört zu dem Bild, der Sprache und dem Markt, in denen Sie ihn erzeugt haben, und verschwindet beim Wechsel des Produkts. Eine Übersetzung in die gerade offene Sprache wird ohne Vorschlag sofort für dieses eine Bild gespeichert; Alt-Texte, die Sie bei anderen Bildern getippt haben, bleiben Entwürfe. Bei einem Bild, das selbst noch nicht gespeichert ist, sind diese Knöpfe gesperrt, bis Sie es gespeichert haben. „Übersetzen“ in einer anderen Sprache geht immer vom gespeicherten Alt-Text der Hauptsprache aus, nicht vom Inhalt des Feldes — bei einem Bild ohne Alt-Text in der Hauptsprache ist der Button deshalb mit einem Hinweis gesperrt. Bei einer Datei aus der Mediathek, die nur in einer Varianten-Galerie liegt, kennt die Seite deren Alt-Text nicht: Dort bleibt der Button bedienbar, und fehlt der Alt-Text in der Hauptsprache, sagt es die Info-Box. „In alle Sprachen übersetzen“ schreibt sofort in die anderen Sprachen — deshalb ist der Button nur bedienbar, solange der Alt-Text der Hauptsprache keine ungespeicherten Änderungen hat. Ist die Bildfreigabe eingeschaltet, sieht sie dabei genau dieses eine Bild — und beschreibt nicht eines, das nur zufällig daneben liegt.",
          ],
        },
        {
          heading: "Mit Vorlagen",
          paragraphs: [
            "Alt-Text-Vorlagen legen pro Bildposition und Sprache einen Text fest, etwa „Eleganter {Farbe} Keramik-Blumentopf“ für das Hauptbild, und wenden ihn in einem Durchgang auf alle Varianten an.",
          ],
        },
        {
          heading: "Übersetzen",
          paragraphs: [
            "Alt-Texte werden wie jedes andere Feld in alle Sprachen übersetzt und nach denselben Regeln aufgefrischt, wenn sich das Original ändert. Ist im Editor ein Markt gewählt, zeigt der Bildmanager die Alt-Texte dieses Marktes (hat der Markt keinen eigenen, den der Sprache) und speichert Änderungen nur für diesen Markt. „In alle Sprachen übersetzen“ schreibt immer den Text der Sprache selbst, den auch Märkte ohne eigenen Text verwenden.",
            "Übersetzen lässt sich nur ein Alt-Text, den es in der Hauptsprache gibt. Hat ein Bild dort noch keinen, ist sein Alt-Text-Feld in den anderen Sprachen gesperrt und sagt das — tragen Sie ihn zuerst in der Hauptsprache ein und speichern Sie.",
            "Ändern Sie den Alt-Text eines Produktbilds im Shopify-Admin, mit einer anderen App oder einem Skript, versucht die App ihn bei eingeschalteter automatischer Übersetzung ebenfalls zu übersetzen: Sprachen, in denen das Bild noch keine Übersetzung hat, werden ergänzt, und schon vorhandene Übersetzungen werden neu übersetzt, damit sie zum neuen Text passen. Hat inzwischen jemand eine Übersetzung selbst geändert — etwa weil Ihr Skript sie gleich nach dem Alt-Text selbst geschrieben hat —, bleibt sie unberührt. Ändern Sie einen Alt-Text kurz nach einer Änderung der App am selben Produkt, prüft die App das Produkt nach etwa einer Minute noch einmal, damit auch diese Änderung nicht untergeht. Das geschieht sofort, wenn Shopify die App über die Änderung am Produkt benachrichtigt, und das tut es bei den üblichen Wegen, einen Alt-Text zu ändern. Zusätzlich prüft die App einmal täglich die Alt-Texte aller Bilder Ihres Shops, auch die von Bildern, die zu keinem Produkt gehören. Ein im Shopify-Admin geänderter Alt-Text wird deshalb in aller Regel spätestens nach einer Nacht übersetzt, bei sehr vielen Änderungen auf einmal verteilt sich die Arbeit auf mehrere Nächte. Leeren Sie einen Alt-Text auf diesem Weg, entfernt die App seine Übersetzungen, wenn das automatische Übersetzen oder das Löschen bei Änderung des Haupttexts (Einstellungen → KI-Anweisungen → Übersetzungen) eingeschaltet ist; sind beide aus, bleiben sie stehen. Ein von Ihnen gesetztes Tageslimit für automatische Übersetzungen gilt auch hier; ein Produkt oder ein Bild ohne Produkt zählt dabei als eine Einheit, und die tägliche Prüfung nutzt höchstens den noch freien Teil Ihres Limits.",
            "Bei einem Bild aus Ihrer Dateibibliothek, das zu keinem Produkt gehört — etwa eines, das Sie in eine Varianten-Galerie gewählt haben —, wird ein geänderter Alt-Text der Hauptsprache automatisch neu in alle anderen Sprachen übersetzt, sofern Sie das automatische Übersetzen eingeschaltet haben (Einstellungen → Übersetzungen); Marktfassungen werden dabei entfernt, weil sie Ihre eigene Formulierung sind. Ist das automatische Übersetzen aus, entfernt die App stattdessen die Übersetzungen, weil sie einen Text beschreiben würden, den es nicht mehr gibt; haben Sie auch das Löschen von Übersetzungen bei Änderung des Originals ausgeschaltet, bleiben sie erhalten. Gelingt eine automatische Übersetzung nicht (etwa weil Shopify gerade nicht antwortet), holt die App sie in der folgenden Nacht nach. Werden die Sprachen Ihres Shops nicht gelesen, erscheint beim Speichern ein Hinweis, und die Übersetzung wird ebenfalls nachgeholt.",
          ],
        },
      ],
    },

    webp: {
      title: "WebP-Konvertierung",
      summary: "Bilder in das platzsparende WebP-Format umwandeln — schnellere Seiten ohne sichtbaren Qualitätsverlust.",
      sections: [
        {
          heading: "Warum WebP",
          paragraphs: [
            "WebP-Dateien sind bei gleicher Bildqualität meist deutlich kleiner als JPEG oder PNG. Kleinere Bilder laden schneller, und das grösste Bild einer Seite entscheidet oft über ihre gemessene Ladezeit.",
          ],
        },
        {
          heading: "So geht's",
          paragraphs: [
            "Im Image Variant Manager wählen Sie Bilder aus und starten die Umwandlung. Sie läuft im Hintergrund; das umgewandelte Bild ersetzt das Original an allen Stellen, an denen es verwendet wird, inklusive Varianten-Zuordnung und Alt-Text.",
            "Pro Bild dauert die Umwandlung meist einige Sekunden; Sie können währenddessen weiterarbeiten. Wartet eine Umwandlung nach 24 Stunden noch immer auf ihren Start, wird sie abgebrochen, das Original bleibt unverändert und das Bild wird Ihrem Kontingent wieder gutgeschrieben.",
          ],
        },
      ],
      tips: [
        "Uploads und Umwandlungen zählen gegen ein monatliches Kontingent Ihres Plans; die Nutzung sehen Sie unter Einstellungen → Plan.",
      ],
    },

    keywords: {
      title: "Keyword-Bibliothek und Zuordnung",
      summary:
        "Keywords sammeln, recherchieren und auf Produkte, Kollektionen, Seiten und Artikel verteilen — pro Sprache.",
      sections: [
        {
          heading: "Die Bibliothek",
          paragraphs: [
            "Unter SEO → Keywords sammeln Sie Suchbegriffe in Gruppen, etwa „Holzspielzeug“. Neue Begriffe tragen Sie ein oder lassen sich Vorschläge machen. Jede Sprache hat ihre eigenen Keywords — was auf Deutsch gesucht wird, ist auf Französisch ein anderes Wort.",
          ],
        },
        {
          heading: "Verteilen",
          paragraphs: [
            "„Auf Inhalte verteilen“ ordnet die Keywords einer Gruppe passenden Inhalten zu. Im KI-Modus wählt die KI pro Inhalt ein primäres und mehrere sekundäre Keywords; im manuellen Modus entscheiden Sie selbst. Pro Inhalt und Sprache sind bis zu fünf Keywords möglich.",
          ],
        },
        {
          heading: "Nutzen",
          paragraphs: [
            "Die zugewiesenen Keywords erscheinen in der Seitenleiste des Editors. Der SEO-Score prüft, ob sie in Titel, Beschreibung und Meta-Texten vorkommen, und die KI berücksichtigt sie beim Generieren und Verbessern.",
          ],
        },
      ],
    },

    "seo-score": {
      title: "SEO-Score und Lesbarkeit im Editor",
      summary: "Ein Live-Score, der beim Tippen reagiert — und ehrliche Hinweise zur Lesbarkeit Ihres Textes.",
      sections: [
        {
          heading: "Der Score",
          paragraphs: [
            "Die Seitenleiste zeigt für den aktuellen Eintrag einen Wert von 0 bis 100. Er bewertet Titel, Beschreibung, SEO-Titel, Meta-Beschreibung, Alt-Texte und die Verwendung Ihrer Keywords, und er ändert sich während Sie tippen — Sie müssen nicht speichern, um die Wirkung zu sehen. Jede Abweichung ist einzeln aufgeführt.",
          ],
        },
        {
          heading: "Lesbarkeit",
          paragraphs: [
            "Darunter steht eine eigene Lesbarkeits-Analyse: zu lange Sätze, zu lange Absätze, fehlende Zwischenüberschriften. Eine Punktzahl gibt es nur für Deutsch, Englisch und Spanisch, weil es nur dafür geprüfte Formeln gibt — für andere Sprachen wäre eine Zahl schlicht falsch.",
          ],
        },
        {
          heading: "Übersicht",
          paragraphs: [
            "Unter SEO → Übersicht sehen Sie die Verteilung der Scores im ganzen Shop und die häufigsten Probleme — mit Sprung direkt in den betroffenen Eintrag und der Möglichkeit, Probleme per KI zu beheben.",
            "Behebt die KI einen Text in der Hauptsprache, behandelt die App die Übersetzungen davon genauso wie beim Speichern im Editor: Je nach Ihrer Einstellung unter Einstellungen → Übersetzungen werden die alten Übersetzungen entfernt oder, bei aktiver automatischer Übersetzung, neu übersetzt. Ob ein Text wirklich bei Shopify angekommen ist, wird dabei geprüft — andernfalls gilt der Eintrag als fehlgeschlagen.",
          ],
        },
      ],
    },

    crawl: {
      title: "Website-Crawl und On-Page-Bericht",
      summary:
        "Die App besucht Ihren Shop wie eine Suchmaschine und berichtet, was ankommt — nicht nur, was in der Datenbank steht.",
      sections: [
        {
          heading: "Schritt 1: Auslieferung",
          paragraphs: [
            "Der Crawl ruft Ihre Storefront Seite für Seite ab, in allen Sprachen. Der erste Bericht zeigt, was nicht ankommt: kaputte Seiten und Links, Serverfehler, Weiterleitungen, langsame Antworten — auf Wunsch auch defekte externe Links.",
          ],
        },
        {
          heading: "Schritt 2: On-Page und Indexierung",
          paragraphs: [
            "Der zweite Bericht liest denselben Crawl: Darf Google eine Seite indexieren (noindex, Canonical)? Hat sie eine H1, eine Meta-Beschreibung, genug Inhalt, Bilder mit Alt-Text? Gibt es doppelte Titel?",
            "Die Berichte filtern Fehlalarme heraus — etwa Richtlinien-Seiten, die sich technisch gar nicht mit einer Meta-Beschreibung versehen lassen, oder bewusst ausgeschlossene Seiten. Wo ein Befund zu einem Inhalt gehört, öffnet ein Klick den passenden Editor.",
            "Seiten, die extrem gross oder extrem verschachtelt sind, wertet der Bericht nicht aus; sie fehlen dann in den Befunden, statt als in Ordnung zu gelten. Der Scan weist dann darauf hin und zeigt keine Liste der Seiten ohne interne Links.",
          ],
        },
        {
          heading: "Wann",
          paragraphs: [
            "Den Crawl starten Sie mit „Jetzt scannen“; zusätzlich läuft er wöchentlich automatisch. Ein Vergleich zeigt, was sich seit dem letzten Lauf verändert hat. Alle Befunde lassen sich als CSV exportieren.",
          ],
        },
      ],
    },

    performance: {
      title: "Ladezeit und Qualität",
      summary: "Einzelne Seiten mit Google PageSpeed Insights testen und echte Nutzerdaten aus Ihrem Shop sehen.",
      sections: [
        {
          heading: "Labormessung",
          paragraphs: [
            "Unter SEO → Ladezeit & Qualität testen Sie eine Seite mit Google PageSpeed Insights: Core Web Vitals wie LCP, CLS und INP, dazu Barrierefreiheit und Best Practices aus demselben Testlauf. Jeder Wert hat eine Erklärung, was er misst und was ihn in Shopify-Shops typischerweise verschlechtert.",
          ],
        },
        {
          heading: "Echte Besucher",
          paragraphs: [
            "Mit der App-Einbettung „Web Vitals“ misst die App die Werte bei Ihren tatsächlichen Besuchern. Diese Daten weichen oft deutlich von der Labormessung ab und sind das, was Google bewertet. Bei wenig Traffic dauert es ein paar Tage, bis genug Messungen vorliegen.",
          ],
        },
      ],
      tips: [
        "Die App diagnostiziert die Ladezeit, verändert aber nie Ihren Theme-Code. Die Hinweise sagen Ihnen, wo die Ursache liegt — etwa bei einer bestimmten App oder einem zu grossen Bild.",
      ],
    },

    "search-console": {
      title: "Google Search Console",
      summary: "Echte Klicks, Impressionen und Positionen von Google, direkt in der App.",
      sections: [
        {
          heading: "Verbinden",
          paragraphs: [],
          steps: [
            "SEO → Search Console öffnen.",
            "Mit dem Google-Konto anmelden, das Zugriff auf die Property Ihres Shops hat.",
            "Die Property auswählen.",
          ],
        },
        {
          heading: "Was Sie sehen",
          paragraphs: [
            "Für welche Suchbegriffe Ihre Seiten erscheinen, wie oft sie angeklickt werden und auf welcher Position sie stehen — mit Verlauf und Export. So sehen Sie, ob Ihre Keywords und Texte wirken, und finden Begriffe, für die Sie schon fast gut ranken.",
          ],
        },
      ],
      tips: ["Die Search-Console-Anbindung ist in den Plänen Pro und Max enthalten."],
    },

    redirects: {
      title: "Weiterleitungen und 404-Fehler",
      summary: "301-Weiterleitungen verwalten, Weiterleitungsketten auflösen und häufige 404-Fehler beheben.",
      sections: [
        {
          heading: "Weiterleitungen verwalten",
          paragraphs: [
            "Unter SEO → Weiterleitungen sehen, suchen, anlegen und löschen Sie die Weiterleitungen Ihres Shops. Import und Export nutzen zwei Spalten, Quellpfad und Zielpfad; beim Import werden auch Exporte aus Shopify, Yoast und Rank Math erkannt.",
          ],
        },
        {
          heading: "Ketten",
          paragraphs: [
            "Leitet A auf B und B auf C weiter, macht jeder Besuch einen Umweg. Die App findet solche Ketten und Schleifen in Ihrer Weiterleitungsliste und lässt Sie A direkt auf C zeigen.",
          ],
        },
        {
          heading: "404-Fehler",
          paragraphs: [
            "Adressen, die Besucher aufrufen und die nicht existieren, werden gesammelt und nach Häufigkeit sortiert. Für jede können Sie direkt eine Weiterleitung auf die passende Seite anlegen. Erfasst werden sie, sobald eine App-Einbettung der App im Theme aktiv ist.",
          ],
        },
      ],
    },

    "internal-links": {
      title: "Interne Verlinkung",
      summary: "Findet Stellen, an denen Sie Produkte oder Kollektionen erwähnen, aber noch nicht verlinken.",
      sections: [
        {
          heading: "Wie es funktioniert",
          paragraphs: [
            "Die App durchsucht Blog-Artikel, Seiten und Produktbeschreibungen nach Erwähnungen Ihrer Produkte und Kollektionen, die noch kein Link sind. Jeder Fund erscheint als Vorschlag mit dem Textausschnitt. Nach jedem Scan steht oben, wie viele Vorschläge neu dazugekommen sind — oder, wenn keiner gefunden wurde oder der Scan fehlgeschlagen ist, warum.",
          ],
        },
        {
          heading: "Übernehmen",
          paragraphs: [
            "Vor dem Annehmen sehen Sie eine Vorschau des Textes mit dem neuen Link; nach Ihrer Bestätigung wird er eingefügt und in Shopify gespeichert. Abgelehnte Vorschläge tauchen bei späteren Scans nicht wieder auf. Interne Links helfen Besuchern weiter und zeigen Suchmaschinen, welche Seiten zusammengehören. Extrem grosse oder extrem verschachtelte Texte werden übersprungen; dort können Sie den Link von Hand im Editor setzen.",
          ],
        },
      ],
    },

    "sitemap-indexnow": {
      title: "Sitemap und IndexNow",
      summary: "Steuern, was in Ihrer Sitemap steht, und Suchmaschinen sofort über Änderungen informieren.",
      sections: [
        {
          heading: "Sitemap",
          paragraphs: [
            "Shopify erzeugt die sitemap.xml selbst. Unter SEO → Sitemap sehen Sie, was darin steht, und bekommen Vorschläge, welche Seiten besser ausgeschlossen werden — etwa Dankeseiten oder leere Kollektionen. Ein Ausschluss setzt Shopifys Metafeld seo.hidden und lässt sich jederzeit zurücknehmen.",
          ],
        },
        {
          heading: "IndexNow",
          paragraphs: [
            "IndexNow benachrichtigt Bing und weitere Suchmaschinen sofort, wenn eine Seite neu, geändert oder entfernt ist, statt auf den nächsten Besuch des Crawlers zu warten. Die App richtet den nötigen Schlüssel ein und meldet Änderungen automatisch — auch wenn Sie Seiten im Bulk-Editor veröffentlichen oder verbergen.",
          ],
        },
      ],
      tips: ["IndexNow ist in den Plänen Pro und Max enthalten."],
    },

    hreflang: {
      title: "hreflang-Prüfung",
      summary: "Prüft für mehrsprachige Shops, ob jede veröffentlichte Sprache wirklich übersetzt ist.",
      sections: [
        {
          heading: "Worum es geht",
          paragraphs: [
            "Shopify teilt Suchmaschinen über hreflang mit, dass es eine Seite in jeder veröffentlichten Sprache gibt. Ist sie in einer Sprache nicht übersetzt, zeigt Google dort den Originaltext unter einer fremdsprachigen Adresse — für Besucher verwirrend und für das Ranking schwach.",
          ],
        },
        {
          heading: "Der Bericht",
          paragraphs: [
            "Unter SEO → hreflang sehen Sie pro Sprache, wie viele Inhalte vollständig, teilweise oder gar nicht übersetzt sind, und springen direkt zu den Lücken.",
          ],
        },
      ],
      tips: ["In einem Shop mit nur einer Sprache ist dieser Bereich ausgegraut, weil es nichts zu prüfen gibt."],
    },

    "structured-data": {
      title: "Strukturierte Daten und Social-Vorschauen",
      summary:
        "JSON-LD für Rich Results bei Google und Open-Graph-Tags für geteilte Links — und eine Prüfung, dass nichts doppelt ist.",
      sections: [
        {
          heading: "Was ausgeliefert wird",
          paragraphs: [
            "Die App-Einbettung „Strukturierte Daten“ liefert schema.org-Markup für Produkte, Kollektionen, Artikel, Organisation, Breadcrumbs, FAQs und Videos aus. „Social-Vorschauen“ ergänzt Open-Graph- und Twitter-Tags, damit ein geteilter Link mit Bild, Titel und Beschreibung erscheint.",
          ],
        },
        {
          heading: "Erst messen, dann einschalten",
          paragraphs: [
            "Viele Themes liefern bereits eigenes Markup. Doppeltes Markup erzeugt Fehler in Googles Test. Unter SEO → Strukturierte Daten liest die App deshalb den letzten Crawl und sagt Ihnen pro Typ, ob Sie ihn einschalten sollten, ob er schon von Ihrem Theme oder einer anderen App kommt oder ob noch keine Messung vorliegt. Die Schalter kommen erst am Ende.",
          ],
        },
        {
          heading: "Videos",
          paragraphs: [
            "Für Produktvideos übernimmt die App das Upload-Datum automatisch aus Shopify. Für YouTube-Links in Varianten-Galerien kennt Shopify kein Datum; die Prüfung listet diese Produkte auf, damit Sie ein Datum hinterlegen können.",
          ],
        },
      ],
    },

    "ai-discovery": {
      title: "agents.md und llms.txt",
      summary: "Die Dateien, die KI-Assistenten über Ihren Shop lesen — erzeugt aus Ihrem Katalog und aktuell gehalten.",
      sections: [
        {
          heading: "Was die Dateien sind",
          paragraphs: [
            "/agents.md und /llms.txt sind Dateien, die KI-Assistenten und KI-Crawler lesen, um einen Shop zu verstehen: wer Sie sind, was Sie verkaufen, wo Ihre Richtlinien stehen. Shopify liefert eine Standardfassung aus; die App ersetzt sie durch eine, die aus Ihrem Katalog erzeugt ist.",
          ],
        },
        {
          heading: "Erzeugen und prüfen",
          paragraphs: [
            "Unter SEO → KI-Suche erzeugen Sie beide Dateien mit einem Klick. Den einleitenden Absatz schreiben Sie selbst — auf Wunsch mit KI-Unterstützung —, der Rest wird aus Ihren Produkten, Kollektionen und Richtlinien erzeugt. Danach ruft die App die echte Adresse ab und zeigt, ob wirklich Ihre Fassung ausgeliefert wird.",
            "Auf Wunsch aktualisiert die App die Dateien automatisch, wenn sie veraltet sind. „Unsere Fassung entfernen“ gibt die Adresse jederzeit an Shopify zurück.",
          ],
        },
        {
          heading: "robots.txt",
          paragraphs: [
            "Derselbe Bereich prüft, ob Ihre robots.txt KI-Crawler aussperrt — manche Themes und Apps tun das, ohne dass es jemand bemerkt.",
          ],
        },
      ],
    },

    "catalog-readiness": {
      title: "Katalog-Bereitschaft und KI-Besuche",
      summary: "Was einem Produkt fehlt, bevor KI-Kanäle es aufgreifen — und wie viele Besucher aus KI-Assistenten kommen.",
      sections: [
        {
          heading: "Katalog-Bereitschaft",
          paragraphs: [
            "Shopify gibt geeignete Produkte automatisch an KI-Kanäle weiter. Ob ein Produkt geeignet ist, hängt an seiner Vollständigkeit. Die App prüft für alle aktiven Produkte fünf Angaben — Marke, Kategorie, GTIN/Barcode, Beschreibung und Bild — und listet, was fehlt.",
          ],
        },
        {
          heading: "Besuche aus KI-Assistenten",
          paragraphs: [
            "Mit eingeschalteter Web-Vitals-Einbettung zählt die App Besuche, die aus ChatGPT, Perplexity, Gemini, Copilot und anderen Assistenten kommen — ohne Cookies und ohne personenbezogene Daten, pro Tag und Landingpage.",
            "Zwei Grenzen gehören dazu: Klicks aus Google AI Overviews sehen aus wie normale Google-Besuche, und Claude gibt keine Herkunft weiter. Beide werden nicht gezählt — lieber zu wenig als falsch.",
          ],
        },
      ],
    },

    "product-details": {
      title: "Produktdetails, Preise und Lager",
      summary:
        "Hersteller, Tags, Kategorie, Kollektionen, Preise, Lagerbestand und Vertriebskanäle — direkt neben den Texten.",
      sections: [
        {
          heading: "Merchandising",
          paragraphs: [
            "Im Bereich „Details“ des Produkt-Editors bearbeiten Sie Hersteller, Produkttyp, Tags, Shopifys Produktkategorie, Kollektionsmitgliedschaften, Theme-Vorlage und Status. Die Theme-Vorlage wählen Sie aus den Vorlagen, die es in Ihrem veröffentlichten Theme tatsächlich gibt.",
          ],
        },
        {
          heading: "Preise, Versand und Lager",
          paragraphs: [
            "Für jede Variante: Verkaufspreis, Vergleichspreis, Einkaufspreis, SKU, Barcode, Gewicht und Zollangaben. Den Lagerbestand liest die App live aus Shopify und schreibt ihn nur, wenn sich der Wert seit dem Laden nicht verändert hat — eine zwischenzeitliche Bestellung wird also nie überschrieben.",
          ],
        },
        {
          heading: "Optionen übersetzen",
          paragraphs: [
            "Unter jeder Option im Varianten-Bereich — auch im zugeklappten Zustand — übersetzt „Übersetzen“ den Optionsnamen und seine Werte in alle Sprachen; „In alle Sprachen übertragen“ übernimmt sie unverändert. Bei einer geöffneten Option stehen die beiden Buttons zwischen „Löschen“ und „Fertig“. Ist eine Option blau unterlegt, fehlt ihr in mindestens einer Sprache noch eine Übersetzung. Haben Sie eine Option geändert, speichern Sie zuerst: Bis die Änderung gespeichert ist, bleiben die Buttons gesperrt, damit nicht der alte Text übersetzt wird.",
            "Ist eine Eingabe bei den Optionen oder Metafeldern ungültig (leerer Optionsname oder -wert, leere Zeile, ungültiges Metafeld), erscheint eine rote Meldung und beim Speichern wird nichts gespeichert, auch nicht Bilder, Alt-Texte oder Texte. Korrigieren oder verwerfen Sie zuerst die markierte Eingabe und speichern Sie dann erneut.",
            "Wurde das Ergebnis einer Speicherung nicht bestätigt und eine Option ist nach dem Neuladen nicht mehr da, nennt eine Warnung die neuen Werte, die dazu eingegeben waren und nicht behalten werden konnten. Geben Sie sie dann erneut ein.",
          ],
        },
        {
          heading: "Metafelder",
          paragraphs: [
            "Im Bereich „Metafelder“ bearbeiten Sie in der Hauptsprache die Werte der Metafelder, die Sie unter Einstellungen → Metafields aktiviert haben. Ein Listenfeld zeigt einen Eintrag pro Zeile; leere Zeilen werden ignoriert. Passt ein Eintrag nicht zum Typ der Liste, markiert die App die Zeile am Feld, und es wird nichts gespeichert, bis Sie sie korrigieren.",
            "Leeren Sie ein Metafeld und speichern, entfernt Shopify den Wert samt seinen Übersetzungen. Das Feld bleibt trotzdem im Editor stehen, bis Sie Ihre Produkte das nächste Mal vollständig synchronisieren: Geben Sie bis dahin einen neuen Wert ein und speichern, wird das Metafeld wieder angelegt. Hat inzwischen jemand anderes — etwa im Shopify-Admin oder eine andere App — dort einen Wert gesetzt, überschreibt die App ihn nicht: Sie werden informiert, und das Feld zeigt danach den aktuellen Wert. Mit 🌍 neben einem Metafeld übersetzen Sie seinen gespeicherten Wert in alle Sprachen; solange Sie das Feld geändert und noch nicht gespeichert haben — und kurz nach dem Speichern, bis die Seite den gespeicherten Wert neu geladen hat —, ist der Knopf gesperrt. Mehrzeilige Felder, Listen und Rich-Text übersetzt die App nicht automatisch, weil Zeilenumbrüche oder die Liste verloren gingen; dort geben Sie die Übersetzung von Hand ein. Kann die App beim Wiederanlegen eines geleerten Metafelds nicht prüfen, ob Shopify schon einen Wert hat, speichert sie nichts und lässt Ihren Wert im Feld — speichern Sie dann einfach noch einmal. Lehnt Shopify einen Wert ab — etwa weil er nicht zum Feldtyp passt oder zu lang ist —, bleibt Ihr Text im Feld stehen, die App nennt Shopifys Begründung, und für dieses Feld wird nichts gespeichert: Passen Sie den Wert an und speichern Sie erneut, oder verwerfen Sie die Änderung. Weil Shopify Metafelder gemeinsam entgegennimmt, können andere Metafelder, die Sie im selben Zug gespeichert haben, zurückgesetzt worden sein, und andere Teile des Speicherns können trotzdem durchgegangen sein — prüfen Sie das nach. Erlaubt Shopify der App das Schreiben dieses Metafelds nicht, bleibt der Wert ebenfalls im Feld; verwerfen Sie dann die Änderung. Haben Sie die Optionen oder Metafelder eines Produkts gespeichert, können Sie sofort zu einem anderen Produkt wechseln und dort weiterarbeiten: Das Speichern läuft im Hintergrund weiter, auch wenn Sie in der App zu einer anderen Seite wechseln. Schließen oder aktualisieren Sie den Browser-Tab erst, wenn die Meldung erschienen ist — der Browser warnt Sie davor —, und warten Sie auch mit dem Verlassen der App über das Shopify-Menü, bis Sie wissen, dass das Speichern abgeschlossen ist. Sobald das Speichern fertig ist, meldet die App mit dem Namen des Produkts, ob es gespeichert wurde. Wurde etwas nicht gespeichert, müssen Sie den eingegebenen Text erneut eingeben; er wird nicht für Sie aufbewahrt, sobald Sie das Produkt verlassen haben. Ein Feld nur aus Leerzeichen wird nicht gespeichert — leeren Sie es ganz, um den Wert zu entfernen.",
            "Ändern Sie den Namen einer Option, den Namen eines Optionswerts oder den Text eines Metafelds im Shopify-Admin, mit einer anderen App oder per Import, übersetzt die App ihn bei eingeschalteter automatischer Übersetzung ebenfalls: Sprachen ohne Übersetzung werden ergänzt, Übersetzungen, die Shopify als veraltet kennzeichnet, werden aufgefrischt, und bereits passende Übersetzungen bleiben unberührt. Bei Metafeldern gilt das nur für einzeilige Texte. Leeren Sie einen dieser Texte direkt in Shopify, entfernt die App seine Übersetzungen, wenn das automatische Übersetzen oder das Löschen bei Änderung des Haupttexts eingeschaltet ist (sonst bleiben sie stehen); ein geänderter Text löscht dagegen nie eine Übersetzung. Das erste Mal merkt sich die App nur den aktuellen Stand und übersetzt noch nichts. Voraussetzung ist, dass Shopify die App über die Änderung am Produkt benachrichtigt; das geschieht auch bei einer reinen Metafeld-Änderung. Ein von Ihnen gesetztes Tageslimit gilt auch hier; ein Produkt zählt dabei als eine Einheit.",
          ],
        },
        {
          heading: "Sichtbarkeit",
          paragraphs: [
            "Ein aktives Produkt ist nicht automatisch sichtbar: Es muss auch in einem Vertriebskanal veröffentlicht sein. Die App zeigt, in welchen Kanälen, Regionen und B2B-Katalogen ein Produkt erscheint.",
          ],
        },
      ],
    },

    "collection-rules": {
      title: "Kollektionen und ihre Regeln",
      summary: "Manuelle und automatische Kollektionen, der Regel-Editor und die Sortierung.",
      sections: [
        {
          heading: "Zwei Arten",
          paragraphs: [
            "Manuelle Kollektionen enthalten die Produkte, die Sie hinzufügen. Automatische Kollektionen bestimmen ihre Mitglieder über Regeln, etwa „Tag ist Sale“ oder „Preis unter 50“. Mitglieder automatischer Kollektionen werden in der App angezeigt, lassen sich aber nicht von Hand ändern — Shopify würde das ablehnen oder sofort rückgängig machen.",
          ],
        },
        {
          heading: "Der Regel-Editor",
          paragraphs: [
            "Im Kollektions-Editor bearbeiten Sie die Bedingungen einer automatischen Kollektion: Tag, Produkttyp, Hersteller, Preis, Kategorie, Metafelder und mehr, mit ein- und ausschliessenden Bedingungen. Bedingungen, die die App nicht verlustfrei darstellen kann, bleiben schreibgeschützt, damit nichts versehentlich verändert wird.",
          ],
        },
        {
          heading: "Sortierung",
          paragraphs: [
            "Die Sortierung bestimmt die Reihenfolge der Produkte im Shop. „Manuell“ heisst: die Reihenfolge, die Sie im Shopify-Admin festlegen; alle anderen Werte sortieren automatisch.",
          ],
        },
      ],
    },

    "store-texts": {
      title: "Richtlinien, Checkout- und Systemtexte",
      summary: "Die Texte ausserhalb des Katalogs: Richtlinien, Benachrichtigungen, Versandarten, Filter, Abo-Pläne und mehr.",
      sections: [
        {
          heading: "Was dazugehört",
          paragraphs: ["Unter „Inhalte“ finden Sie neben dem Katalog:"],
          list: [
            "Richtlinien — Rückgabe, Datenschutz, AGB, Versand.",
            "Benachrichtigungen — E-Mail-Vorlagen, Zahlungstexte und andere Systemtexte von Shopify.",
            "Versand & Zustellung — die Namen der Versandarten, wie sie im Checkout erscheinen.",
            "Filter — die Beschriftungen der Storefront-Filter.",
            "Abo-Pläne — Namen und Beschreibungen Ihrer Abo-Optionen.",
            "Shop-Metadaten — Name und Beschreibung des Shops.",
            "Cookie-Banner — die Texte Ihres Zustimmungsbanners, sobald Shopify das für Apps freigibt.",
          ],
        },
        {
          heading: "Bearbeiten und übersetzen",
          paragraphs: [
            "Diese Texte bearbeiten und übersetzen Sie im gewohnten Editor. Einige davon verwaltet Shopify selbst: Dort ist die Hauptsprache schreibgeschützt und wird im Shopify-Admin gepflegt, die Übersetzungen erledigen Sie in der App.",
          ],
        },
      ],
    },
  },
};
