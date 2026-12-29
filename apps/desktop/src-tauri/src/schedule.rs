//! When the app looks for updates by itself (src/tray.rs `start_update_check`): shortly after
//! launch, then every few hours. The app starts at login and stays in the tray, so a check at
//! launch alone can be weeks old — and at login the network may not be up yet.

use std::time::{Duration, SystemTime};

/// After launch, so the check never slows the first window down.
pub const STARTUP_DELAY: Duration = Duration::from_secs(10);
pub const INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
/// The first wait after a check without an answer. It doubles up to `RETRY_MAX`.
pub const RETRY: Duration = Duration::from_secs(5 * 60);
pub const RETRY_MAX: Duration = Duration::from_secs(60 * 60);
/// How often the clock is read. The wall clock, not one long sleep: a sleeping computer stops
/// the sleep too, and the check due meanwhile comes right after it wakes.
pub const TICK: Duration = Duration::from_secs(60);

#[derive(Debug)]
pub struct Schedule {
    due: SystemTime,
    failures: u32,
}

impl Schedule {
    pub fn new(now: SystemTime) -> Self {
        Self {
            due: now + STARTUP_DELAY,
            failures: 0,
        }
    }

    /// How long to wait before looking at the clock again. `None`: a check is due.
    pub fn wait(&mut self, now: SystemTime) -> Option<Duration> {
        // The clock was set back: without this the next check would wait for the old time.
        self.due = self.due.min(now + INTERVAL);
        match self.due.duration_since(now) {
            Ok(left) if !left.is_zero() => Some(left.min(TICK)),
            _ => None,
        }
    }

    /// `answered`: the check reached the release, with or without a new version there.
    pub fn done(&mut self, now: SystemTime, answered: bool) {
        self.failures = if answered { 0 } else { self.failures + 1 };
        self.due = now
            + match self.failures {
                0 => INTERVAL,
                n => (RETRY * 2u32.saturating_pow(n - 1)).min(RETRY_MAX),
            };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: SystemTime = SystemTime::UNIX_EPOCH;
    const HOUR: Duration = Duration::from_secs(60 * 60);

    #[test]
    fn checks_after_launch_then_every_six_hours() {
        let start = T0 + HOUR * 1000;
        let mut s = Schedule::new(start);
        assert_eq!(s.wait(start), Some(STARTUP_DELAY));
        let first = start + STARTUP_DELAY;
        assert_eq!(s.wait(first), None);
        s.done(first, true);
        assert_eq!(s.wait(first), Some(TICK));
        assert!(s.wait(first + HOUR * 6 - TICK).is_some());
        assert_eq!(s.wait(first + HOUR * 6), None);
    }

    #[test]
    fn a_check_missed_while_asleep_comes_right_after() {
        let start = T0 + HOUR * 1000;
        let mut s = Schedule::new(start);
        s.done(start, true);
        assert_eq!(s.wait(start + HOUR * 30), None);
    }

    #[test]
    fn a_failure_is_tried_again_soon_and_less_often_each_time() {
        let start = T0 + HOUR * 1000;
        let mut s = Schedule::new(start);
        let mut minutes = Vec::new();
        for _ in 0..40 {
            s.done(start, false);
            minutes.push(s.due.duration_since(start).unwrap().as_secs() / 60);
        }
        assert_eq!(minutes[..5], [5, 10, 20, 40, 60]);
        assert!(minutes[5..].iter().all(|m| *m == 60));
        s.done(start, true);
        assert_eq!(s.due, start + INTERVAL);
    }

    #[test]
    fn a_clock_set_back_does_not_put_the_check_off() {
        let start = T0 + HOUR * 1000;
        let mut s = Schedule::new(start);
        s.done(start, true);
        let back = start - HOUR * 500;
        assert!(s.wait(back).is_some());
        assert_eq!(s.wait(back + INTERVAL), None);
    }
}
