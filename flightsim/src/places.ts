// Spawn points around Catalonia: position (degrees), heading (° from north), altitude (m above sea level).
export interface Place {
  name: string;
  lat: number;
  lon: number;
  heading: number;
  alt: number;
}

export const PLACES: Place[] = [
  { name: 'Pedraforca (LiDAR detail)', lat: 42.23001, lon: 1.74704, heading: 288, alt: 2505 },
  { name: 'Vilanova i la Geltrú (LiDAR 1 m)', lat: 41.20057, lon: 1.72983, heading: 0, alt: 180 },
  { name: 'Montserrat', lat: 41.555, lon: 1.79, heading: 25, alt: 1350 },
  { name: 'Barcelona from the sea', lat: 41.33, lon: 2.2, heading: 330, alt: 600 },
  { name: 'Montseny', lat: 41.71, lon: 2.37, heading: 45, alt: 1800 },
  { name: 'Vall de Núria · Puigmal', lat: 42.33, lon: 2.12, heading: 0, alt: 2700 },
  { name: "Pica d'Estats", lat: 42.6, lon: 1.36, heading: 20, alt: 3400 },
  { name: 'Aigüestortes', lat: 42.55, lon: 0.94, heading: 70, alt: 2800 },
  { name: 'Cap de Creus', lat: 42.27, lon: 3.24, heading: 50, alt: 450 },
  { name: 'Girona (3D city)', lat: 41.979, lon: 2.821, heading: 25, alt: 190 },
  { name: 'Tarragona (3D city)', lat: 41.103, lon: 1.255, heading: 20, alt: 200 },
  { name: "Delta de l'Ebre", lat: 40.66, lon: 0.62, heading: 100, alt: 400 },
  { name: 'Lleida (3D city)', lat: 41.605, lon: 0.627, heading: 0, alt: 330 },
  { name: 'Barcelona · Sagrada Família (3D city)', lat: 41.393, lon: 2.185, heading: 330, alt: 260 },
  { name: 'Olot (3D city)', lat: 42.17, lon: 2.48, heading: 0, alt: 650 },
  { name: 'Reus (3D city)', lat: 41.145, lon: 1.098, heading: 30, alt: 320 },
  { name: 'Figueres · Dalí museum (3D city)', lat: 42.262, lon: 2.955, heading: 40, alt: 260 },
  { name: 'Reus (3D city)', lat: 41.145, lon: 1.098, heading: 30, alt: 320 },
  { name: 'Figueres · Dalí museum (3D city)', lat: 42.262, lon: 2.955, heading: 40, alt: 260 },
];
