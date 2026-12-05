import React, { useState } from 'react';
import { DashboardScreen } from './components/DashboardScreen.js';
import { PreFlightScreen } from './components/PreFlightScreen.js';
import type { PreFlightResult } from './types/k8s.js';

export const App: React.FC = () => {
  const [preFlight, setPreFlight] = useState<PreFlightResult | null>(null);

  if (!preFlight) {
    return <PreFlightScreen onSuccess={(res) => setPreFlight(res)} />;
  }

  return <DashboardScreen preFlight={preFlight} />;
};
