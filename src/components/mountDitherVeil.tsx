import React from 'react';
import { createRoot } from 'react-dom/client';
import DitherVeil from './DitherVeil';

export const DitherVeilShowcase: React.FC = () => {
  return (
    <div style={{ width: '100%', height: '600px', position: 'relative' }}>
      <DitherVeil
        src="https://images.unsplash.com/photo-1737071371043-761e02b1ef95?q=80&w=1400&auto=format&fit=crop"
        pattern="floyd"
        pixelSize={2}
        inkColor="#120f17"
        paperColor="#f4f1ea"
        revealRadius={200}
        softness={0.6}
        linger={1}
        fit="contain"
        rimColor="#a78bfa"
        palette="duotone"
        levels={2}
        contrast={1.15}
        brightness={0}
        rim={0}
        reverse={false}
        wander={false}
        clickBurst
      />
    </div>
  );
};

function mountDitherVeilShowcase() {
  const container = document.getElementById('nx-dither-veil-root');
  if (!container) return;
  if (container.getAttribute('data-nx-mounted') === 'true') return;
  container.setAttribute('data-nx-mounted', 'true');

  createRoot(container).render(
    <React.StrictMode>
      <DitherVeilShowcase />
    </React.StrictMode>
  );
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mountDitherVeilShowcase, { once: true });
} else {
  mountDitherVeilShowcase();
}
