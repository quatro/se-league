// The agreed 2027 Majors calendar: [date, games, kind]
const W = (mon, n) => [0, 1, 2, 3].slice(0, n).map((i) => { const d = new Date(`${mon}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + i); return [d.toISOString().slice(0, 10), 2, 'league'] })
export const games = [
  ['2027-03-20', 4, 'league'], ...W('2027-03-22', 2), ['2027-03-27', 4, 'league'],
  ...W('2027-04-12', 4), ['2027-04-17', 4, 'league'],
  ...W('2027-04-19', 4),
  ...W('2027-04-26', 4), ['2027-05-01', 4, 'league'],
  ...W('2027-05-03', 4), ['2027-05-08', 4, 'league'],
  ...W('2027-05-10', 4),
  ...W('2027-05-17', 2),
  ['2027-05-22', 4, 'qf'], ['2027-05-24', 2, 'sf'], ['2027-05-26', 1, 'final'],
]
const off = (d, l) => [d, 'off', l]
export const days = [
  ['2027-03-20', 'note', 'Opening Day'],
  off('2027-04-03', 'No games — weekend before spring break'),
  ...['05', '06', '07', '08', '09'].map((x) => off(`2027-04-${x}`, 'Spring break')),
  off('2027-04-10', 'No games — weekend after spring break'),
  off('2027-04-24', 'Weekend off'),
  off('2027-05-15', 'Weekend off'),
  ['2027-05-18', 'note', 'Regular season ends'],
  ['2027-05-19', 'rain', 'Makeup date'], ['2027-05-20', 'rain', 'Makeup date'], ['2027-05-21', 'rain', 'Makeup date · seeding locked after'],
  ['2027-05-22', 'note', 'Quarterfinals'], ['2027-05-24', 'note', 'Semifinals'], ['2027-05-26', 'note', 'Final'],
  ['2027-05-27', 'rain', 'Final rain date'], ['2027-05-29', 'rain', 'Final backup'],
]
