"use client";

import { useEffect, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { supabase } from "@/lib/supabase";

interface Stop {
  id: string;
  name: string;
  lat: number;
  lon: number;
  seq: number;
  active: boolean;
}

const mainIcon = L.icon({
  iconUrl: "/ubicacion.png",
  iconRetinaUrl: "/ubicacion.png",
  iconSize: [32, 32],
  iconAnchor: [16, 32],
});

const stopIcon = L.icon({
  iconUrl: "/stop.png",
  iconSize: [32, 32],
  iconAnchor: [16, 32],
});

const nearestStopIcon = L.icon({
  iconUrl: "/stop.png",
  iconSize: [48, 48],
  iconAnchor: [24, 48],
});

const busIcon = L.icon({
  iconUrl: "https://cdn-icons-png.flaticon.com/512/3448/3448339.png", 
  iconSize: [40, 40],
  iconAnchor: [20, 20],
});

export default function Map() {
  const mapRef = useRef<L.Map | null>(null);
  const markerRef = useRef<L.Marker | null>(null);
  const nearestMarkerRef = useRef<L.Marker | null>(null);
  const walkingRouteRef = useRef<L.Polyline | null>(null);
  const busMarkersRef = useRef<{ [key: string]: L.Marker }>({});
  
  // REFERENCIAS PARA LÓGICA DE MOVIMIENTO
  const hasCenteredRef = useRef(false);
  const timeoutRef = useRef<any>(null);         // Watchdog de desconexión
  const lastPositionRef = useRef<{lat: number, lon: number} | null>(null);
  const lastMoveTimeRef = useRef<number>(Date.now()); 

  const [firstPoint, setFirstPoint] = useState<{ lat: number; lon: number } | null>(null);
  const stopsRef = useRef<Stop[]>([]);

  // Empieza en 'offline' (ROJO) hasta que reciba la primera señal
  const [serviceStatus, setServiceStatus] = useState<'waiting' | 'active' | 'offline'>('offline');
  const [lastUpdateInfo, setLastUpdateInfo] = useState<string>("Esperando señal...");

  // 1. Cargar Paraderos
  async function loadStops(map: L.Map) {
    const { data, error } = await supabase
      .from("stops")
      .select("*")
      .eq("active", true)
      .order("seq", { ascending: true });

    if (error) return;
    stopsRef.current = data as Stop[];
    stopsRef.current.forEach((stop) => {
      L.marker([stop.lat, stop.lon], { icon: stopIcon }).addTo(map).bindPopup(stop.name);
    });
  }

  // 2. Cargar Ruta
  async function loadRoute(map: L.Map) {
    const { data, error } = await supabase.from("routes").select("geojson").single();
    if (error || !data) return;
    L.geoJSON(data.geojson, {
      style: { weight: 5, opacity: 0.8, color: '#2563eb' },
    }).addTo(map);
  }

  // 3. Matemáticas
  function distanceMeters(lat1: number, lon1: number, lat2: number, lon2: number) {
    const R = 6371e3;
    const φ1 = (lat1 * Math.PI) / 180;
    const φ2 = (lat2 * Math.PI) / 180;
    const Δφ = ((lat2 - lat1) * Math.PI) / 180;
    const Δλ = ((lon2 - lon1) * Math.PI) / 180;
    const a = Math.sin(Δφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  // 4. Paradero cercano
  function getNearestStop(lat: number, lon: number) {
    let minDist = Infinity;
    let nearest: { stop: Stop; distance: number } | null = null;
    stopsRef.current.forEach((stop) => {
      const d = distanceMeters(lat, lon, stop.lat, stop.lon);
      if (d < minDist) {
        minDist = d;
        nearest = { stop, distance: d };
      }
    });
    return nearest;
  }

  // 5. API Ruta Caminando
  async function fetchWalkingRoute(lat1: number, lon1: number, lat2: number, lon2: number) {
    try {
      const apiKey = process.env.NEXT_PUBLIC_ORS_API_KEY;
      if (!apiKey) return null;
      const res = await fetch(
        "https://api.openrouteservice.org/v2/directions/foot-walking/geojson",
        {
          method: "POST",
          headers: { "Authorization": apiKey, "Content-Type": "application/json" },
          body: JSON.stringify({ coordinates: [[lon1, lat1], [lon2, lat2]] }),
        }
      );
      if (!res.ok) return null;
      return await res.json();
    } catch (err) { return null; }
  }

  // 6. Resaltar + Dibujar
  async function highlightNearest(map: L.Map, userLat: number, userLon: number) {
    const nearest: any = getNearestStop(userLat, userLon);
    if (!nearest) return;
    const { stop } = nearest;

    if (nearestMarkerRef.current) nearestMarkerRef.current.remove();
    nearestMarkerRef.current = L.marker([stop.lat, stop.lon], { icon: nearestStopIcon })
      .addTo(map)
      .bindPopup(`Paradero más cercano:<br>${stop.name}`)
      .openPopup();

    const routeData: any = await fetchWalkingRoute(userLat, userLon, stop.lat, stop.lon);
    if (!routeData || !routeData.features || routeData.features.length === 0) return;
    const coords = routeData.features[0].geometry.coordinates.map((c: number[]) => [c[1], c[0]]);

    if (walkingRouteRef.current) walkingRouteRef.current.remove();
    walkingRouteRef.current = L.polyline(coords, {
      weight: 4, dashArray: "10 10", color: "#ea580c"
    }).addTo(map);

    map.fitBounds(walkingRouteRef.current.getBounds(), { padding: [50, 50] });
  }

  // === 7. LÓGICA DEL SEMÁFORO (VERDE - NARANJA - ROJO) ===
  function updateBusMarker(payload: any) {
    if (!mapRef.current) return;
    
    // Si entramos aquí, ES PORQUE HAY SEÑAL. Salimos del estado ROJO.
    console.log("DATA recibida:", payload.lat);

    const { bus_id, lat, lon } = payload;
    const map = mapRef.current;
    const now = Date.now();
    const timeString = new Date().toLocaleTimeString();

    setLastUpdateInfo(timeString);

    // --- A) DETECTAR MOVIMIENTO ---
    const lastLat = lastPositionRef.current?.lat || 0;
    const lastLon = lastPositionRef.current?.lon || 0;
    const hasMoved = (lat !== lastLat || lon !== lastLon);

    if (hasMoved) {
      //SE MUEVE: Estado VERDE y actualizamos el reloj de movimiento
      console.log("En movimiento...");
      lastPositionRef.current = { lat, lon };
      lastMoveTimeRef.current = now; 
      setServiceStatus('active');
      
      if (!hasCenteredRef.current) {
        map.flyTo([lat, lon], 16, { duration: 1.5 });
        hasCenteredRef.current = true;
      }
    } else {
      // QUIETO: Verificamos cuánto tiempo lleva así
      const timeSinceLastMove = now - lastMoveTimeRef.current;
      
      if (timeSinceLastMove > 60000) { 
         // Si > 1 minuto quieto, cambiamos a NARANJA
         console.log("💤 Quieto por > 1 min");
         setServiceStatus('waiting'); 
      } else {
         // Si < 1 minuto, mantenemos VERDE (es una parada breve)
         setServiceStatus('active'); 
      }
    }

    // --- B) WATCHDOG PARA EL ESTADO ROJO ---
    // Si dejan de llegar paquetes por 65 segundos, asumimos desconexión
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    
    timeoutRef.current = setTimeout(() => {
      console.log("SEÑAL PERDIDA (Driver apagado)");
      setServiceStatus('offline'); // <--- AQUI CAMBIA A ROJO
    }, 65000); 

    // --- C) DIBUJAR EN MAPA ---
    if (busMarkersRef.current[bus_id]) {
      busMarkersRef.current[bus_id].setLatLng([lat, lon]);
    } else {
      const newMarker = L.marker([lat, lon], { icon: busIcon })
        .addTo(map)
        .bindPopup(`Bus activo`);
      busMarkersRef.current[bus_id] = newMarker;
    }
  }

  // 8. Inicialización
  useEffect(() => {
    if (mapRef.current) return;

    const map = L.map("map", {
      center: [-15.84, -70.0219],
      zoom: 14,
      zoomControl: false,
    });
    
    L.control.zoom({ position: 'bottomright' }).addTo(map);
    mapRef.current = map;

    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "© OpenStreetMap contributors",
    }).addTo(map);

    loadStops(map);
    loadRoute(map);

    map.on("click", (e: L.LeafletMouseEvent) => {
      if (firstPoint) return;
      const { lat, lng } = e.latlng;
      setFirstPoint({ lat, lon: lng });
      if (markerRef.current) markerRef.current.remove();
      markerRef.current = L.marker([lat, lng], { icon: mainIcon }).addTo(map);
      highlightNearest(map, lat, lng);
    });

    // Suscripción
    const channel = supabase
      .channel("positions-tracker")
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "positions" }, (payload) => {
        updateBusMarker(payload.new);
      })
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
    };
  }, [firstPoint]);

  // === LÓGICA VISUAL DEL PANEL ===
  // Definimos colores y textos según el estado
  let statusColor = "";
  let statusText = "";
  let statusMessage = "";
  let dotColor = "";
  let pingColor = "";

  if (serviceStatus === 'active') {
    statusColor = "bg-emerald-100 text-emerald-700 border-emerald-200";
    statusText = "EN RUTA (En Movimiento)";
    dotColor = "bg-emerald-500";
    pingColor = "bg-emerald-400";
    statusMessage = `Último movimiento: ${lastUpdateInfo}`;
  } else if (serviceStatus === 'waiting') {
    statusColor = "bg-orange-100 text-orange-700 border-orange-200";
    statusText = "DETENIDO / ESPERANDO";
    dotColor = "bg-orange-500";
    pingColor = "hidden"; // No parpadea en naranja
    statusMessage = "El bus está detenido o esperando pasajeros.";
  } else {
    // ESTADO ROJO (OFFLINE)
    statusColor = "bg-red-100 text-red-700 border-red-200";
    statusText = "FUERA DE SERVICIO";
    dotColor = "bg-red-500";
    pingColor = "hidden";
    statusMessage = "No hay señal del conductor. El servicio puede haber finalizado.";
  }

  return (
    <div className="relative w-full h-full">
      <div id="map" className="w-full h-full z-0 outline-none focus:outline-none bg-zinc-100" />

      {/* PANEL FLOTANTE */}
      <div className="absolute top-4 left-4 z-[400] pointer-events-none">
        <div className="bg-white/95 backdrop-blur shadow-xl rounded-xl p-4 border border-zinc-200 max-w-xs pointer-events-auto transition-all duration-300">
          
          <h3 className="font-bold text-slate-800 text-sm mb-2">Estado del Servicio</h3>
          
          <div className={`flex items-center gap-2 text-xs font-bold px-3 py-1.5 rounded-lg border transition-colors duration-500 ${statusColor}`}>
            <span className="relative flex h-2.5 w-2.5">
              {serviceStatus === 'active' && (
                <span className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${pingColor}`}></span>
              )}
              <span className={`relative inline-flex rounded-full h-2.5 w-2.5 ${dotColor}`}></span>
            </span>
            {statusText}
          </div>

          <div className="mt-3 pt-2 border-t border-zinc-100">
             <p className={`text-[10px] font-mono leading-tight ${serviceStatus === 'offline' ? 'text-red-400' : 'text-slate-500'}`}>
               {statusMessage}
             </p>
          </div>
        </div>
      </div>
    </div>
  );
}