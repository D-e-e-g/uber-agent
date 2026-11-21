// What the synthetic week (syntheticWeek.ts) lands as, for the E2E replay
// through the built CLI (cli-e2e.test.ts).
//
// The synthetic week: one earnings day (Tue Jun 2) of a plain trip ($14.82,
// tip $3.25, 4 points), a two-leg CT run ($22.40, tip $3.25, 6 points), a
// driver cancel ($0.00, summary card only) and a $5.00 earnings guarantee.
// Day: net fare 37.22 - 6.50 = 30.72, other 5.00, tips 6.50, total 42.22;
// 1 + 2 + 0 trips in run = 3 Uber trips over 2 completed runs.
export const CANCEL_UUID = '2c3d4e5f-3333-4444-8555-666677778888';
export const EXPECTED_RUNS_CSV = [
  'earnings_date,start_time,merchant,type,duration_min,miles,total,tip,toll,status,dropoff_area,run_uuid,trips_in_run',
  '2026-06-02,4:18 PM,Pizza Place (12-34 Example Ave),Shop and pay,44,4.38,14.82,3.25,0.0,completed,"56 Sample St, Queens, NY 11102, US",0a1b2c3d-1111-4222-8333-444455556666,1',
  '2026-06-02,5:05 PM,Noodle Shop (78 Placeholder Blvd),EATS Delivery,62,6.12,22.4,3.25,0.0,completed,"90 Fictional Rd, Queens, NY 11104, US",1b2c3d4e-2222-4333-8444-555566667777,2',
  `2026-06-02,6:12 PM,Taco Stand (5 Demo Ct),EATS Delivery,0,0.0,0.0,0.0,0.0,driver_canceled,"Sample St, Queens, NY, US",${CANCEL_UUID},0`,
  '',
].join('\n');
export const EXPECTED_DAYS_CSV = [
  'date,day_of_week,online_min,active_min,uber_trip_count,completed_runs,net_fare,other_earnings,tip,total',
  '2026-06-02,Tue,190,165,3,2,30.72,5.0,6.5,42.22',
  '',
].join('\n');
export const EXPECTED_WEEKS_CSV = [
  'week_start,week_end,online_min,active_min,uber_trip_count,net_fare,other_earnings,tip,total,points',
  '2026-06-01,2026-06-08,190,165,3,30.72,5.0,6.5,42.22,10',
  '',
].join('\n');
