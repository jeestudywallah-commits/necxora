import React from 'react';
import { createRoot } from 'react-dom/client';
import AeroShards from './AeroShards';

export const AeroShardsShowcase: React.FC = () => {
  return (
    <div style={{ width: '100%', height: '600px', position: 'relative' }}>
      <AeroShards
        shardColor="#896ABD"
        accentColor="#A855F7"
        placement="full"
        material="glass"
        markers="plus"
        count={1300}
        depthOfField={0.75}
        vignette={0.3}
        mouseInteraction
        pulseOnClick
        holdToGather
      />
    </div>
  );
};

function mountAeroShardsShowcase() {
  const container = document.getElementById('nx-aero-shards-root');
  if (!container) return;
  if (container.getAttribute('data-nx-mounted') === 'true') return;
  container.setAttribute('data-nx-mounted', 'true');

  createRoot(container).render(
    <React.StrictMode>
      <AeroShardsShowcase />
    </React.StrictMode>
  );
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mountAeroShardsShowcase, { once: true });
} else {
  mountAeroShardsShowcase();
}
