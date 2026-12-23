import { defineConfig } from 'vite';

// Le budget de taille est tenu par `npm run check:bundle` (tailles compressées) ; l'avertissement
// de Vite, sur les tailles brutes, ferait double emploi.
export default defineConfig({ build: { chunkSizeWarningLimit: 900 } });
