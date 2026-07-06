import { WebSocket } from "ws";

// server.js redirige les requetes reçues du client MCP vers le socket de l'extension.
// Nous pouvons tester le serveur en nous y rattachant ou en modifiant temporairement sa source pour déclencher un test automatique lors de la connexion.
// Créons une fonction de test direct dans server.js ou un script externe.
// Faisons un script NodeJS qui se connecte au websocket et envoie directement le message "ask" à l'extension si on avait sa socket, mais c'est le serveur qui la détient.
// Pour tester sans interrompre le serveur actuel:
// On peut appeler le serveur via un client MCP stdio qui se lance sur un *autre* port ? Non, conflit port 8085.
// La méthode propre : arrêter le serveur actuel, puis démarrer test-client.js en lui donnant un délai suffisant (10-15s) pour que l'extension détecte la coupure et se reconnecte au nouveau processus.
