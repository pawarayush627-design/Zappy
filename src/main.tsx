import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ZappyEmbedPlayer } from './components/ZappyEmbedPlayer.tsx';
import './index.css';

const embedMatch = window.location.pathname.match(
  /^\/(?:embed|player)\/movie\/(\d+)(?:\/|$)/i
);

createRoot(document.getElementById('root')!).render(
  embedMatch ? <ZappyEmbedPlayer tmdbId={Number(embedMatch[1])} /> : <App />
);
