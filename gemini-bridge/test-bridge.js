import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// On utilise un client qui va parler au serveur existant s'il était lancé par le client
// Mais stdio nécessite de démarrer le subprocess.
// Donc le script test-client.js doit être exécuté pendant que server.js N'EST PAS lancé en arrière-plan.
console.log("Stopping background server first...");
