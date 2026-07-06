import { WebSocket } from "ws";

// Un client websocket temporaire pour demander au serveur d'envoyer la commande à l'extension
// Cependant, le protocole MCP attend des inputs stdio.
// Créons plutot un WebSocket direct sur le port 8085 en se faisant passer pour un client WebSocket ou en initiant une connexion additionnelle.
// test-client.js doit être exécuté tel quel, mais sans que "node server.js" tourne à part, ou en le configurant correctement.
// Ajoutons un fichier pour envoyer le websocket direct à l'extension (port 8085).
// Mais l'extension n'écoute pas sur 8085, elle s'y connecte en tant que client.
// Donc le serveur (port 8085) relaie les messages.
