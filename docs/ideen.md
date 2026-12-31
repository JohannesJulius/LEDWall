# Ideen für spätere Updates

Gesammelte Wünsche, noch nicht umgesetzt.

## Wände zu einer größeren Wand zusammenfassen

*Notiert am 29.12.2026 · umgesetzt in v1.9.0 (Tab Raum → „Wände zusammenfassen“)*

Mehrere einzelne Wände sollen sich in der App per Software aneinanderreihen lassen, sodass daraus
eine größere Wand entsteht. Beispiel: Wand 1 und Wand 3 nebeneinander, oder übereinander, oder
andere Anordnungen.

Ziel:
- Die App rechnet mit dem **Seitenverhältnis der zusammengesetzten Wand**. Vorschau, Editor und
  Patterns passen sich daran an.
- Die Bilder werden passend **auf die beteiligten Wände aufgeteilt**: jede Wand bekommt ihren
  Ausschnitt.

Offene Fragen für die Umsetzung:
- Wie verhält sich das zum bestehenden Raum-Setup (Wände mit Regionen in der Leinwand, LWS1 in der
  Bank)? Möglicherweise reicht dort eine „Gruppe“, die die Leinwand auf die Gesamtgröße setzt.
- Abstände oder Versatz zwischen den Wänden (Lücke, unterschiedliche Höhen)?
- Muss das mit Sender (Pi und Pico 2W), Direktbetrieb und Live-Vorschau gleich funktionieren?
