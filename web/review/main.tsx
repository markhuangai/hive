import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/ibm-plex-mono/latin-500.css';
import '../src/styles.css';
import './style.css';
import { Review } from './Review';
const container = document.getElementById('root');
if (container) {
  const root = createRoot(container);
  if (new URLSearchParams(window.location.search).get('view') === 'root') {
    const { RootReview } = await import('./root/RootReview');
    root.render(<RootReview />);
  } else {
    root.render(<Review />);
  }
}
