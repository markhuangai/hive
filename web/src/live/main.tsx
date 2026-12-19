import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-mono/latin-600.css';
import '../styles.css';
import { createThemeSession } from '../theme';
import { Access } from './Access';

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');
const theme = createThemeSession();
document.documentElement.dataset.theme = theme.getSnapshot();
createRoot(root).render(<Access themeSession={theme} />);
