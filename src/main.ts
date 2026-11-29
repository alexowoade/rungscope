import './style.css';
import { mountInstrument } from './ui/app';

const root = document.querySelector<HTMLElement>('#app');
if (root === null) {
  throw new Error('RungScope bootstrap failed: required mount element #app was not found in the document');
}

mountInstrument(root);
