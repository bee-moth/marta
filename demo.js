// Generates simulated feed records in the exact shape MARTA returns,
// so the UI can be developed and tried without an API key.

const LINES = {
  RED: {
    stations: ['NORTH SPRINGS', 'SANDY SPRINGS', 'DUNWOODY', 'MEDICAL CENTER', 'BUCKHEAD', 'LINDBERGH',
      'ARTS CENTER', 'MIDTOWN', 'NORTH AVE', 'CIVIC CENTER', 'PEACHTREE CENTER', 'FIVE POINTS', 'GARNETT',
      'WEST END', 'OAKLAND CITY', 'LAKEWOOD', 'EAST POINT', 'COLLEGE PARK', 'AIRPORT'],
    ends: { N: 'North Springs', S: 'Airport' },
    dirs: ['N', 'S'],
  },
  GOLD: {
    stations: ['DORAVILLE', 'CHAMBLEE', 'BROOKHAVEN', 'LENOX', 'LINDBERGH', 'ARTS CENTER', 'MIDTOWN',
      'NORTH AVE', 'CIVIC CENTER', 'PEACHTREE CENTER', 'FIVE POINTS', 'GARNETT', 'WEST END', 'OAKLAND CITY',
      'LAKEWOOD', 'EAST POINT', 'COLLEGE PARK', 'AIRPORT'],
    ends: { N: 'Doraville', S: 'Airport' },
    dirs: ['N', 'S'],
  },
  BLUE: {
    stations: ['HAMILTON E HOLMES', 'WEST LAKE', 'ASHBY', 'VINE CITY', 'OMNI DOME', 'FIVE POINTS',
      'GEORGIA STATE', 'KING MEMORIAL', 'INMAN PARK', 'EDGEWOOD CANDLER PARK', 'EAST LAKE', 'DECATUR',
      'AVONDALE', 'KENSINGTON', 'INDIAN CREEK'],
    ends: { W: 'Hamilton E Holmes', E: 'Indian Creek' },
    dirs: ['W', 'E'],
  },
  GREEN: {
    stations: ['BANKHEAD', 'ASHBY', 'VINE CITY', 'OMNI DOME', 'FIVE POINTS', 'GEORGIA STATE',
      'KING MEMORIAL', 'INMAN PARK', 'EDGEWOOD CANDLER PARK'],
    ends: { W: 'Bankhead', E: 'Edgewood Candler Park' },
    dirs: ['W', 'E'],
  },
};

function fmtTime(d) {
  return d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true, timeZone: 'America/New_York' });
}
function fmtDateTime(d) {
  const date = d.toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric', timeZone: 'America/New_York' });
  return `${date} ${fmtTime(d)}`;
}
function waitingLabel(s) {
  if (s <= 0) return 'Boarding';
  if (s < 45) return 'Arriving';
  return `${Math.round(s / 60)} min`;
}

exports.generate = function generate() {
  const now = new Date();
  // Shift trains slowly over time so refreshes look alive.
  const tick = Math.floor(now.getTime() / 1000);
  const out = [];

  for (const [line, cfg] of Object.entries(LINES)) {
    const headway = line === 'GREEN' ? 1200 : 600; // seconds between trains
    cfg.dirs.forEach((dir, di) => {
      const forward = di === 1; // second direction travels toward the end of the station list
      const list = forward ? cfg.stations : [...cfg.stations].reverse();
      list.forEach((st, i) => {
        if (i === list.length - 1) return; // terminal: no departures in this direction
        for (let k = 0; k < 2; k++) {
          const offset = (i * 137 + di * 300 + line.length * 41) % headway;
          const secs = ((offset - tick) % headway + headway) % headway + k * headway - 20;
          const trainId = String(100 + ((Math.floor((tick + offset) / headway) + k) % 80) + Object.keys(LINES).indexOf(line) * 100);
          out.push({
            DESTINATION: cfg.ends[dir],
            DIRECTION: dir,
            EVENT_TIME: fmtDateTime(now),
            IS_REALTIME: (i + k) % 5 === 0 ? 'false' : 'true',
            LINE: line,
            NEXT_ARR: fmtTime(new Date(now.getTime() + secs * 1000)),
            STATION: `${st} STATION`,
            TRAIN_ID: trainId,
            WAITING_SECONDS: String(secs),
            WAITING_TIME: waitingLabel(secs),
            DELAY: `T${Math.max(0, secs % 600)}S`,
            LATITUDE: (33.75 + Math.sin(i) * 0.08).toFixed(6),
            LONGITUDE: (-84.39 + Math.cos(i) * 0.08).toFixed(6),
          });
        }
      });
    });
  }
  return out;
};
