import React from 'react';

const Landing: React.FC = () => (
  <section className="text-center">
    <h1 className="text-4xl font-semibold mb-4" style={{color: '#0d6efd'}}>
      Smart Parking. Smarter Cities.
    </h1>
    <p className="text-lg text-navy mb-6">
      Find, reserve and manage parking spaces in real time with intelligent IoT technology.
    </p>
    <div className="flex justify-center space-x-4">
      <button className="px-6 py-2 bg-primary text-white rounded hover:bg-primary/80 transition">
        Find Parking
      </button>
      <button className="px-6 py-2 bg-accent text-white rounded hover:bg-accent/80 transition">
        How It Works
      </button>
    </div>
  </section>
);

export default Landing;
