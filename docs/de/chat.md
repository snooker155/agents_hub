# Chat

Die Eingangstür. Sie sprechen direkt mit jedem Agenten im Workspace: kein Knoten, keine Aufgabe, keine Einrichtung.

## Was Sie ansprechen können

- **Einen Agenten**: ein Agent antwortet.
- **Einen Flow**: der ganze Graph läuft, mit Streaming pro Knoten.
- **Ein Team**: die Besetzung bearbeitet die Anfrage über ihr gemeinsames Board.

Die Auswahl steht standardmäßig auf dem Standard-Chat-Agenten des Workspace. Das ist der Hauptagent, solange Sie ihn nicht geändert haben.

Eine Unterhaltung, in der noch nichts steht, öffnet sich mit dem Nachrichtenfeld in der Mitte der Seite: darüber, an wen die Nachricht geht, darunter Beispielanfragen dieses Agenten oder Flows (ein Klick setzt eine ins Feld, wo Sie sie ändern und senden). Nach der ersten Nachricht steht das Feld am Fuß der Unterhaltung. Auf einem Telefon steht es von Anfang an dort, mit den Beispielen darüber.

**Auf einem Telefon** ist die Seite für eine schmale Spalte gebaut. Eine Antwort ist der Text auf der Seite, von Rand zu Rand, ohne Blase darum, und die Dateien, die sie berührt hat, folgen dem Text ohne Trennlinie; Ihre eigene Nachricht behält ihre Blase. Das Nachrichtenfeld hat keinen Platzhalter und keine Zeile darunter. Seine Plus-Schaltfläche öffnet ein Blatt, das vom unteren Bildschirmrand aufsteigt, über die ganze Breite und über dem Feld, mit der Überschrift **Sitzung** und einem eigenen Kreuz; es enthält neben den Anhängen auch die Einstellungen des Chats. Die Anhänge sind drei Schaltflächen nebeneinander ganz oben: eine Datei vom Telefon, eine Datei des Arbeitsbereichs und ein Datensatz des Hubs. Jede der beiden letzten öffnet ein Fenster über den ganzen Bildschirm, und wer es ohne Auswahl verlässt, kommt zum Blatt zurück. Unter den Schaltflächen: ein Schalter über die ganze Breite des Blatts, ob ein Agent, ein Flow oder ein Team antwortet, danach Zeilen für den, der antwortet, das Projekt und die Ansicht (Chat oder Build). Jede nennt die Wahl und öffnet ihre Liste an der Stelle des Blatts und in dessen Höhe, die der Ansichten mit einer Zeile dazu, was jede ist; danach der Auto-Modus und die Auslastung des Kontexts. Beim Wechsel zu Flows oder Teams wird der erste vorhandene genommen; gibt es keinen, lässt sich nichts senden oder anhängen, und das steht über den drei Schaltflächen. Die obere Leiste der App ist dort die ganze Kopfzeile: Ihre erste Schaltfläche, die auf anderen Seiten das Menü öffnet, öffnet die Liste der Chats; dann folgt, mit dem Zeichen seiner Art, der Name dessen, der antwortet, auf den verbleibenden Platz gekürzt (ein Tippen darauf öffnet das Blatt), danach die Schaltflächen für den Bereich Prozess und die Artefakte, deren eigene Kopfzeilen so hoch sind wie diese Leiste. Die Liste der Chats fährt dort von links herein: In ihrer Kopfzeile stehen in derselben Ecke die Schaltfläche des Menüs, der Titel der Seite und die Suche, und **Neuer Chat** steht an ihrem Fuß, in der Mitte. Das Menü schiebt sich über die Liste, die darunter stehen bleibt, sodass das Kreuz des Menüs zur Liste zurückführt.

## Wo ein Turn läuft

Das Backend führt den Agenten nicht selbst aus. Ein Turn wird an ein Replikat eines [Dienstes](services.md) übergeben: an den eigenen Dienst des Agenten im Workspace, falls er einen hat, sonst an den Runner des Workspace, einen Prozess, der genau dafür bereitgehalten wird. Das Replikat führt die ganze Pipeline aus (Prompt, Anhänge, Verdichtung, Werkzeuge, Handoffs, den Run-Datensatz) und streamt seine Events zurück. Die Seite sieht, was sie immer gesehen hat. Der erste Turn in einem Workspace ohne Runner wartet, bis einer gestartet ist, höchstens `AGENTS_HUB_TURN_START_TIMEOUT` Sekunden. Danach bleibt der Runner aktiv (`AGENTS_HUB_RUNNER_MIN`, Standard 1). Mit `AGENTS_HUB_CHAT_EXECUTION=inprocess` (Einstellungen, "Chat-Ausführung") laufen die Turns stattdessen im Backend.

## Was der Agent sieht

Das bisherige Gespräch und seinen eigenen Systemprompt. Er sieht **nicht** andere Gespräche, andere Workspaces oder das, was Sie einem anderen Agenten gesagt haben.

Der Verlauf wird als Nachrichten übertragen, eine pro Turn, nicht als Transkript, das vor Ihre neue Nachricht gesetzt wird. Das Modell liest ihn als Gespräch, und der Teil des Prompts, der sich von Turn zu Turn nicht ändert, bleibt identisch. Genau das macht die unten beschriebenen Anbieter-Caches möglich. Gesendet werden die letzten 40 Turns, jeder auf 4.000 Zeichen begrenzt, insgesamt höchstens 60.000 Zeichen. Was älter ist, entfällt oder wird zu einer Zusammenfassung verdichtet, sobald die Verdichtung greift.

Anhänge, referenzierte Entitäten und der Hinweis auf den Projektbereich gehören zu dem Turn, der sie mitgebracht hat. Sie stehen deshalb in der Nachricht dieses Turns und nicht im Systemprompt.

## Verdichtung

Ein langes Gespräch passt irgendwann nicht mehr in das Modell. Statt den Turn scheitern zu lassen, wird der ältere Teil zu einer einzigen Zusammenfassung verdichtet, und nur der jüngste Abschnitt wird wörtlich gesendet.

- **Wann.** Sobald das Gespräch samt Systemprompt 60 Prozent des Kontextfensters des Modells überschreitet. Ist das Fenster unbekannt (ein lokales Modell, ein Gateway, das nichts meldet), liegt die Schwelle bei 60.000 Zeichen. Die Grenze von 60.000 Zeichen für den Verlauf selbst ist bei einem Modell mit großem Fenster zuerst erreicht. In der Praxis wird deshalb bei kleinem Fenster verdichtet, hinter einem langen Systemprompt oder wenn ein Anbieter den Turn ablehnt.
- **Was erhalten bleibt.** Die jüngsten Turns, immer mindestens vier, werden wörtlich gesendet. Alles davor wird zur Zusammenfassung.
- **Wer sie schreibt.** Derselbe Anbieter und dasselbe Modell, auf dem der Agent läuft, in einem Aufruf ohne Werkzeuge und mit einer Antwort von höchstens etwa 800 Tokens. Schlägt dieser Aufruf fehl, tritt ein verlustbehafteter Ersatz an seine Stelle: die erste Anfrage, die letzten paar verdichteten Turns und eine Markierung, wie viele Nachrichten ohne Zusammenfassung entfallen sind. Der Agent kann dann nach der Lücke fragen, statt sie zu erfinden.
- **Wo sie liegt.** In der Session, zusammen mit der Anzahl der Nachrichten, für die sie steht, und einem Fingerabdruck der letzten davon. So wird sie auch dann an der richtigen Stelle gefunden, wenn das Gesprächsfenster weitergerückt ist. Der nächste Turn liest sie zurück, statt dasselbe Material noch einmal bezahlt zusammenzufassen, und eine spätere Verdichtung erweitert dieselbe Zusammenfassung um alles, was seitdem aus dem jüngsten Abschnitt herausgefallen ist.
- **Bei einem Überlauf.** Lehnt der Anbieter den Turn trotzdem ab, wird der Verlauf verdichtet und der Turn einmal wiederholt. Erst danach erreicht Sie der Fehler "context is full".

Der Turn, der ein Gespräch verdichtet, sendet im Stream ein Event `compaction`, mit der Anzahl der verdichteten Nachrichten und der Länge der Zusammenfassung.

Wie voll der Kontext des Modells ist, steht unter dem Nachrichtenfeld, rechts: ein kurzer Balken und ein Prozentwert, unter dem Mauszeiger die Zahlen und, sobald es eng wird, das Angebot, den Chat zu leeren. Auf dem Telefon hat das Feld keine Zeile darunter, deshalb steht die Anzeige unter **Einstellungen** im Menü der Plus-Schaltfläche, das dort neben den Anhängen auch die Einstellungen des Chats enthält (der Auto-Modus ist der Schalter darüber); ein Punkt auf dem Plus zeigt, dass der Kontext knapp wird (gelb) oder fast aufgebraucht ist (rot).

## Prompt-Caching

Anbieter berechnen für ein Prompt-Präfix, das sie schon haben, nur einen Bruchteil des Eingabepreises. Zwei Dinge sorgen hier dafür.

- **Anthropic** speichert nur zwischen, was markiert ist. Deshalb wird der Systemprompt als Block mit `cache_control: ephemeral` gesendet, und die Session-Zusammenfassung wird dahinter markiert. Ein Systemprompt unter 4.000 Zeichen (etwa 1.024 Tokens) bleibt unmarkiert: Anthropic ignoriert einen so kleinen cachefähigen Block, die Markierung würde also einen Cache-Schreibvorgang bezahlen, auf den kein Lesen folgt.
- **OpenAI** speichert stabile Präfixe von selbst zwischen, ohne dass etwas markiert werden muss. Dafür muss das Präfix von Aufruf zu Aufruf byte-identisch sein. Das erreicht der Versand des Verlaufs als Nachrichten: Vor dem Gespräch wird nichts Turn-spezifisches eingefügt.

Alle anderen Anbieter bleiben unberührt und senden genau das, was sie vorher gesendet haben.

Die Cache-Treffer kommen in der Token-Nutzung des Runs zurück und werden getrennt von frischer Eingabe gemeldet. Die Seite [costs](costs.md) bewertet sie mit dem Cache-Preis des Modells. Ein langes Gespräch kostet also das, was der Anbieter tatsächlich berechnet hat, und nicht das, was es ganz ohne Cache gekostet hätte.

## Anhänge und Verweise

Dateien lassen sich anhängen und Entitäten des Workspace referenzieren, damit der Agent mit der Sache selbst arbeitet und nicht mit Ihrer Beschreibung davon.

Eine Datei, die schon im Workspace liegt, wird über ihre ID angehängt ("Aus den Dateien des Arbeitsbereichs" im Anhängen-Menü). Der Server lädt sie, und sie muss zum Workspace des Chats gehören. Wenn Sie bei einem Upload "Im Workspace speichern" ankreuzen, wird die Datei sofort als Workspace-Datei abgelegt. Spätere Turns, Aufgaben und Speicherpools können sie dann wiederverwenden. Siehe [workspace files](files.md).

Antwortet der Agent aus den Dokumenten eines Speicherpools, listet die Antwort ihre Quellen auf, und jedes `[n]` im Text verweist auf eine davon. Das Event `done` enthält sie als `citations`. Siehe [workspace files](files.md#citations).

## Slash-Befehle

`/help`, `/clear`, `/new` und `/config` werden in der Seite selbst verarbeitet. Ein Agent kann auch eigene Befehle definieren, die in derselben Auswahl erscheinen.

## Bereiche neben dem Gespräch

Rechts in der oberen Leiste sitzen drei Schalter. In der Chat-Ansicht steht zuerst die Schaltfläche **Prozess**: der Graph des Runs, die Werkzeuge und der Token-Verbrauch. **Chat** oder **Build** wählt die Ansicht: nur die Nachrichten oder das ganze Transkript mit Denken, Plan und Werkzeugaufrufen im Text. Die Build-Ansicht zeigt den Run schon, deshalb hat sie keine Schaltfläche Prozess. **Artefakte** und **Code** öffnen die Spalte neben dem Transkript, jeweils nur eine (das Öffnen der einen schließt die andere), und zeigen, wie viele das Gespräch hervorgebracht hat: Dateien, die die Runs geändert haben, und Ansichten, die sie erstellt haben, unter Artefakte, Code-Ausschnitte unter Code. Die Spalte Artefakte listet links die Dateien und Ansichten auf und zeigt rechts die ausgewählte. Der Schalter in ihrer Kopfzeile wählt **Dateien** (die Voreinstellung: jede Datei im heutigen Stand, aus dem Ordner des Workspace gelesen, eine gelöschte Datei erscheint also nicht) oder **Diff** (was die Runs geändert haben, Löschungen eingeschlossen). Eine Ansicht wird in beiden Fällen vollständig dargestellt. Der Prozess ist eine eigene Spalte, rechts vom geöffneten Bereich. Jeder Bereich merkt sich, ob er geöffnet war.

## Code-Panel

Liefert ein Agent einen ausführbaren oder bearbeitbaren Ausschnitt zurück (eine `code`-Ansicht, siehe [views](views.md#code)), öffnet er sich in einem eigenen Panel, statt in einem Codeblock zu stehen: ein Editor, dazu Kopieren, Herunterladen, Ausführen, In Projekt speichern, Besprechen und Bearbeiten. Das Panel listet jeden Code-Ausschnitt der Session auf, sodass Sie zwischen mehreren wechseln können, ohne Ihre Stelle zu verlieren. Darunter listet "Aus Antworten" die Codeblöcke der Antworten dieses Gesprächs auf. Sie heißen nach der Datei, die die Antwort genannt hat, sonst nach der ersten Klasse oder Funktion im Code, sonst nach dem Prompt, auf den sie antworten. Öffnen Sie dort einen Block (oder "Im Code-Panel öffnen" am Block selbst), erscheint er im Editor mit denselben Aktionen wie eine Code-Ansicht: Er läuft so, wie er ist. "Version speichern" führt einen eigenen Verlauf (der Text der Antwort ist Version 1) mit einem Diff zwischen beliebigen zwei Versionen, und "In Projekt speichern" schreibt ihn als Datei in den Ordner eines Projekts. Nichts davon macht daraus eine Ansicht. Das tut "Als View speichern", auf Wunsch: Der Block wird zu einer Code-Ansicht des Gesprächs, die bei den Ansichten aufgelistet wird und einen eigenen Run-Verlauf hat, und er verschwindet aus "Aus Antworten". Die Zahl an der Schaltfläche Code schließt die Blöcke ein. Das Bearbeiten und das Ausführen einer Ansicht erzeugen jeweils eine neue Version. "Besprechen" gibt den Ausschnitt samt Text an den Agenten zurück. "Bearbeiten" beginnt nur eine Anfrage dazu, nutzen Sie es also, solange der Ausschnitt noch frisch im Gespräch ist.

## Delegation aus dem Chat

`run_agent_tool` ist Delegation ohne Aufgabe und funktioniert nur hier, nicht innerhalb einer nachverfolgten Aufgabe. Das Kind läuft bis zum Ende, und seine Ausgabe kommt im Werkzeugergebnis zurück. Der Agent, mit dem Sie sprechen, kann sie also verwenden und Ihnen antworten.

## Handoffs

Ein Agent kann das Gespräch auch abgeben: Mit `handoff_to_agent` antwortet der genannte Agent Ihnen im selben Turn direkt und behält danach das Gespräch. Ein Trenner im Transkript zeigt, wer übernommen hat und warum, und die obere Leiste wechselt zum neuen Agenten. Was der neue Agent vom Gespräch sieht, wird pro Agent festgelegt (das ganze Gespräch, eine Zusammenfassung, die letzten Nachrichten oder nur Ihre letzte Nachricht). Siehe [handoffs](handoffs.md).

## Kosten und Genehmigungen

Alles, was echtes Geld kostet, hält an und fragt nach. Bietet ein Agent an, einen Flow, einen Loop, ein Szenario oder ein Team auszuführen, zeigt er die Schätzung und wartet auf ein klares Ja. "Klingt gut" ist keine Genehmigung, und die Agenten sind angewiesen, es als mehrdeutig zu behandeln.

Der **Automodus** nimmt das Nachfragen für ein Gespräch weg: der Schalter **Auto** unter dem Eingabefeld (auf dem Telefon ein Schalter unter **Einstellungen** im Menü der Plus-Schaltfläche des Feldes) oder Shift+Tab im Feld. Solange er an ist, steht ein Hinweis über dem Gespräch, und jede Bestätigung wird ohne Karte angenommen; die Karten erscheinen trotzdem, markiert als "automatisch freigegeben". Regeln, die einen Aufruf ablehnen, lehnen ihn weiter ab. Ein Administrator kann den Automodus für einen Workspace ausschalten. Siehe [auto mode](hooks.md#auto-mode).

## Die Gesprächsliste

Die Spalte neben dem Chat hat bis zu drei Teile in einer scrollbaren Liste. **Zuletzt**: die neuesten Gespräche des Workspace, gleich in welchem Projekt, zuerst zehn und mit jedem **Mehr anzeigen** zehn weitere. **Projekte**: dieselben Gespräche nach Projekt, eine Gruppe für jedes Projekt des Workspace, auch eines noch ohne Chats. Eine Gruppe ist eine Zeile mit dem Namen des Projekts, eingeklappt, bis Sie darauf klicken; eine lange Gruppe hat ihr eigenes **Mehr anzeigen**. Die Schaltfläche am Ende der Zeile, die beim Überfahren erscheint, beginnt einen neuen Chat in diesem Projekt; so bekommt ein Projekt seinen ersten. **Konnektoren**: die Chats, die ein [Konnektor](connectors.md) führt (Telegram, Slack, Discord, Teams, E-Mail), eine Gruppe pro Konnektor, ebenso eingeklappt, außer der, die den geöffneten Chat enthält.

Eine Zeile ist der Titel des Gesprächs. Darunter sagt ein Etikett nur, was das Gespräch unterscheidet: sein Workspace, wo alle Workspaces aufgelistet sind, ein Team oder ein Flow, mit dem es spricht, der Assistent, eine gespiegelte Kopie. Der Agent und das Projekt werden dort nicht genannt; beide zeigt die obere Leiste des geöffneten Gesprächs. Das Suchsymbol neben **Neuer Chat** findet ein Gespräch über seinen Titel oder über eine Nachricht. Ein Titel, der nicht in seine Zeile passt, läuft unter einem Mauszeiger, der darauf ruht, bis zu seinem Ende durch und kehrt zurück, wenn der Zeiger die Zeile verlässt.

Die drei Punkte einer Zeile (unter dem Mauszeiger; auf dem Telefon immer) öffnen ihr Menü: **Umbenennen** macht den Titel zu einem Feld (Enter speichert, Escape nicht), **In Projekt verschieben** listet die Projekte des Workspace des Gesprächs in einem zweiten Menü daneben auf, mit **Kein Projekt** an erster Stelle, und **Löschen** fragt nach, bevor es das Gespräch entfernt. Ein Titel, den Sie vergeben, bleibt: Das Modell benennt dieses Gespräch nicht mehr. Das Verschieben ändert das Projekt, auf das sich die nächsten Turns des Gesprächs beziehen; einem Gespräch aus einem anderen Workspace wird dort, wo alle Workspaces aufgelistet sind, kein Verschieben angeboten. Eine gespiegelte Kopie lässt sich nur löschen, ein Gespräch mit dem Assistenten hat kein Menü, und eines, das gerade beantwortet wird, zeigt an der Stelle des Menüs die Anzeige und Stopp. Die Liste nutzt dafür `PATCH /api/chats/{id}` (`title`, `project_id`): Nur dieses Feld ändert sich, das Transkript bleibt, wie es ist.

## Gespräche mit dem Assistenten

Die Gespräche des [Assistenten](assistant.md), per Stimme oder Text, werden auch hier aufgelistet, als Text, wie jeder andere Chat, und in jedem Workspace (sie gehören der Person, nicht einem Workspace). Beim Öffnen ist der Assistent gewählt, und eine hier gesendete Nachricht setzt die Unterhaltung fort, auch eine frühere (sie wird zur aktuellen Unterhaltung des Assistenten). Mit einem anderen Agenten beginnt die Nachricht ein gewöhnliches Gespräch, das den Text der Unterhaltung mitnimmt. Das Menü der Zeile benennt eine solche Unterhaltung um und löscht sie wie jeden Chat (sie gehört zu keinem Projekt, also gibt es kein Verschieben); das Löschen der aktuellen Unterhaltung verwirft sie, und der nächste Turn beginnt eine neue. Eine gesprochene Zeile ist als *gesprochen* markiert. Siehe [Assistent, auf der Chat-Seite](assistant.md#the-page).

## Sprache

Das Eingabefeld hat zwei Sprach-Schaltflächen für zwei verschiedene Dinge.

**Diktieren** ist das Mikrofon neben dem Senden-Knopf. Klicken Sie darauf und sprechen Sie, und klicken Sie erneut, um zu enden; oder halten Sie es gedrückt, oder die Leertaste im leeren Feld (oder außerhalb jedes Textfelds), und lassen Sie los. Das Gesagte wird als Text in die Nachricht gesetzt, hinter das bereits Geschriebene, und nichts wird gesendet: Sie lesen es durch, korrigieren es und senden es wie Getipptes. Solange es zuhört, sagt das Feld das über seiner Zeile (**Aufnahme läuft**, die Zeit, ein Pegel), und das Mikrofon ist ein roter Stopp-Knopf; **Abbrechen** dort verwirft die Aufnahme. Die Aufnahme wandelt das Transkriptionsmodell des Workspace der Unterhaltung in Text um (über `/api/assistant/transcribe`), ohne eines die Spracherkennung des Browsers. Gibt es keins von beiden, erscheint kein Mikrofon.

**Der Sprachassistent** ist die Schaltfläche an Stelle des Senden-Knopfs, solange das Feld leer ist. Auf einem breiten Bildschirm öffnet sie den [Assistenten](assistant.md) in dieser Seite als gesprochenes Gespräch. Zuerst sieht die Seite aus wie eine leere Unterhaltung, mit dem Live-Zeichen des Assistenten an der Stelle des Agentennamens und ohne Beispiele; das Mikrofon ist von Anfang an eingeschaltet, Sie können also einfach sprechen. Das Gesagte wird unverändert gesendet und laut beantwortet, und nach der Antwort hört er wieder zu. Ab der ersten Zeile steht das Nachrichtenfeld unten, und darüber wird das Gespräch mit dem Assistenten mitgeschrieben; das Zeichen an seinem Ende zeigt, was der Assistent gerade tut. In einer bereits begonnenen Unterhaltung geöffnet, lässt der Assistent sie auf der Seite stehen: Er antwortet in ihr: Über dem Nachrichtenfeld steht nur sein Zeichen, das zeigt, was er gerade tut, und was Sie sagen oder schreiben, ist ein Turn dieser Unterhaltung mit dem Assistenten als Agenten, als hätten Sie ihm den Chat mit `@assistant` übergeben. Ihre Zeile und die Antwort werden in die Unterhaltung geschrieben (die Antwort wird außerdem vorgelesen), eine Karte, die auf Ihre Entscheidung wartet, steht im Verlauf wie jede andere, und eine eigene Unterhaltung des Assistenten entsteht nicht. Solange er geöffnet ist, gehört der Chat dem Assistenten; das Kreuz gibt ihn dem Agenten, dem Flow oder dem Team zurück, mit dem er vorher lief. Das Aktivierungswort, auf dieser Seite in einer solchen Unterhaltung gesagt, ruft den Assistenten genauso in sie hinein. Das Zeichen liegt auf einer eigenen Unterlage über dem unteren Ende des Verlaufs, und das Nachrichtenfeld behält seine Größe und seine Fußzeile (Auto-Modus, Kontextanzeige), sodass sich nichts verschiebt; was schiefgeht, steht in der Mitte der Fußzeile. Das Feld gehört derweil dem Assistenten: Eine dort geschriebene Nachricht ist sein Turn, das Plus legt Dateien und Datensätze des Hubs dazu, und das Mikrofon darin ist ein Schalter, der das Zuhören aus- und einschaltet. Solange der Assistent arbeitet oder spricht, steht neben dem Mikrofon ein Stopp-Knopf. Was schiefgeht (ein blockiertes Mikrofon, eine abgelehnte Datei), steht unter der Zeile des Feldes. Schaltflächen und Schalter des Assistenten gibt es hier nicht: Seine Einstellungen (die Stimme, ohne Ton) stehen auf seiner Seite. Ein Kreuz an der Stelle der Schaltfläche Sprachassistent oder die Wahl eines Chats in der Liste führt zur Unterhaltung zurück, die so ist, wie Sie sie verlassen haben. Auf einem Telefon öffnet die Schaltfläche die Seite des Assistenten, für diesen Besuch im Modus *Nur Sprache*. Sobald etwas getippt oder angehängt ist, steht an ihrer Stelle wieder der Senden-Knopf. **Assistenten öffnen** in einer Unterhaltung mit dem Assistenten öffnet ihn genauso.

## Telegram

Ein Chat lässt sich mit einem Telegram-Chat verbinden, sodass dasselbe Gespräch vom Telefon aus weitergeht. Siehe [telegram](telegram.md).

Verwandt: [agents](agents.md), [flows](flows.md), [teams](teams.md).
