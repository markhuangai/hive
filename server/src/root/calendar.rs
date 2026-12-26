use super::*;
use jiff::{
    Timestamp,
    civil::{Date, Time, Weekday},
    tz::TimeZone,
};
use rmcp::schemars;

#[derive(Clone, Copy, Serialize, Deserialize, schemars::JsonSchema, PartialEq)]
#[schemars(crate = "rmcp::schemars")]
pub enum Repeat {
    Once,
    #[serde(rename = "Every few minutes")]
    Minutes,
    #[serde(rename = "Every few hours")]
    Hours,
    Daily,
    Weekly,
    #[serde(rename = "Every other week")]
    Fortnight,
    #[serde(rename = "Monthly by date")]
    Monthly,
    #[serde(rename = "Monthly by weekday")]
    Ordinal,
}

#[derive(Clone, Copy, Serialize, Deserialize, schemars::JsonSchema, PartialEq)]
#[schemars(crate = "rmcp::schemars")]
pub enum Delivery {
    Summary,
    #[serde(rename = "Approval request")]
    Approval,
}
impl Delivery {
    pub fn label(self) -> &'static str {
        match self {
            Self::Summary => "Summary",
            Self::Approval => "Approval request",
        }
    }
}

#[derive(Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(deny_unknown_fields)]
pub struct Details {
    pub title: String,
    pub instructions: String,
    #[serde(rename = "quietWhen")]
    pub quiet_when: Option<String>,
    pub team: Option<String>,
    #[serde(rename = "managerId")]
    pub manager_id: Option<String>,
    pub delivery: Delivery,
    pub repeat: Repeat,
    pub zone: String,
    pub date: String,
    pub time: String,
    pub weekday: String,
    pub week: String,
    pub day: i8,
    pub interval: i64,
    pub anchor: String,
}

const INVALID: Error = Error("invalid-timing");
pub(super) const DAYS: [&str; 7] = [
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
    "Sunday",
];
pub(super) const WEEKS: [&str; 5] = ["First", "Second", "Third", "Fourth", "Last"];

pub(super) fn time_zone(name: &str) -> Result<TimeZone> {
    let zone = TimeZone::get(name).map_err(|_| INVALID)?;
    if zone.is_unknown() {
        return Err(INVALID);
    }
    Ok(zone)
}

impl Details {
    pub fn from_tool(mut input: Value, zone: &str, now: i64) -> Result<Self> {
        let timestamp = Timestamp::from_second(now).map_err(|_| INVALID)?;
        let fields = input.as_object_mut().ok_or(INVALID)?;
        let zone = fields
            .entry("zone")
            .or_insert(json!(zone))
            .as_str()
            .ok_or(INVALID)?;
        let zone = time_zone(zone)?;
        let today = zone.to_datetime(timestamp).date();
        let repeat: Repeat =
            serde_json::from_value(input["repeat"].clone()).map_err(|_| INVALID)?;
        // An interval starts from the server clock. Dropping an explicit
        // start could activate automatic work before the owner intended.
        // Validate the model's rule before filling defaults for the editor.
        // Calendar recurrences can have a first date. Intervals cannot.
        let (required, optional): (&[&str], &[&str]) = match repeat {
            Repeat::Once => (&["date", "time"], &[]),
            Repeat::Minutes | Repeat::Hours => (&["interval"], &[]),
            Repeat::Daily => (&["time"], &["date"]),
            Repeat::Weekly | Repeat::Fortnight => (&["time", "weekday"], &["date"]),
            Repeat::Monthly => (&["time", "day"], &["date"]),
            Repeat::Ordinal => (&["time", "weekday", "week"], &["date"]),
        };
        if input.get("anchor").is_some()
            || required.iter().any(|key| input[*key].is_null())
            || ["date", "time", "interval", "weekday", "week", "day"]
                .iter()
                .any(|key| {
                    input.get(*key).is_some() && !required.contains(key) && !optional.contains(key)
                })
        {
            return Err(INVALID);
        }
        let fields = input.as_object_mut().ok_or(INVALID)?;
        let choose_week = repeat == Repeat::Fortnight && !fields.contains_key("date");
        fields.insert("anchor".into(), json!(timestamp.to_string()));
        for (key, value) in [
            ("date", json!(today.to_string())),
            ("time", json!("09:00")),
            ("day", json!(1)),
            ("interval", json!(1)),
            ("weekday", json!("Monday")),
            ("week", json!("First")),
            ("delivery", json!("Summary")),
        ] {
            fields.entry(key).or_insert(value);
        }
        let mut details: Self = serde_json::from_value(input).map_err(|_| INVALID)?;
        if choose_week {
            // Pick the next eligible weekday once. A later time edit must
            // not move an alternate-week task onto the opposite weeks.
            let first = details.next_for(now, Repeat::Weekly)?.ok_or(INVALID)?;
            let instant = Timestamp::from_second(first).map_err(|_| INVALID)?;
            details.date = zone.to_datetime(instant).date().to_string();
        }
        Ok(details)
    }

    pub fn next(&self, after: i64) -> Result<Option<i64>> {
        self.next_for(after, self.repeat)
    }

    fn next_for(&self, after: i64, repeat: Repeat) -> Result<Option<i64>> {
        checked(&self.instructions)?;
        checked(&self.title)?;
        if self.instructions.len() > 8192
            || self.title.len() > 256
            || self.time.len() != 5
            || self.date.len() != 10
            || !(1..=31).contains(&self.day)
            || !(1..=999).contains(&self.interval)
        {
            return Err(INVALID);
        }
        let start: Date = self.date.parse().map_err(|_| INVALID)?;
        let time: Time = self.time.parse().map_err(|_| INVALID)?;
        // Jiff also accepts compact forms like T0900. The chat and
        // schedule editor both require YYYY-MM-DD and HH:MM on the wire.
        if self.date != start.to_string()
            || self.time != format!("{:02}:{:02}", time.hour(), time.minute())
        {
            return Err(INVALID);
        }
        let zone = time_zone(&self.zone)?;
        // Hive creates this timestamp in UTC. Jiff also accepts offsets and
        // other spellings that cannot round-trip through the schedule editor.
        let anchor = self.anchor.parse::<Timestamp>().map_err(|_| INVALID)?;
        if self.anchor != anchor.to_string() {
            return Err(INVALID);
        }
        let anchor = anchor.as_second();
        let target = DAYS
            .iter()
            .position(|v| *v == self.weekday)
            .ok_or(INVALID)?;
        let day = Weekday::from_monday_zero_offset(target as i8).map_err(|_| INVALID)?;
        let ordinal = match WEEKS.iter().position(|v| *v == self.week).ok_or(INVALID)? {
            4 => -1,
            n => n as i8 + 1,
        };
        if matches!(repeat, Repeat::Minutes | Repeat::Hours) {
            let step = self.interval * if repeat == Repeat::Minutes { 60 } else { 3600 };
            return Ok(Some(anchor + ((after - anchor).max(0) / step + 1) * step));
        }
        let today = zone
            .to_datetime(Timestamp::from_second(after).map_err(|_| INVALID)?)
            .date();
        let mut date = start.max(today);
        // Calendar rules use wall time. A gap is skipped and a fold runs once
        // at the earlier instant. A DST gap on March 31 can push the next
        // valid monthly 31st from January all the way to May.
        let instant = |d: Date| {
            zone.to_ambiguous_timestamp(d.to_datetime(time))
                .earlier()
                .map_err(|_| INVALID)
        };
        let mut first = start;
        if repeat == Repeat::Fortnight {
            while first.weekday() != day {
                first = first.tomorrow().map_err(|_| INVALID)?;
            }
            date = date.max(first);
        }
        for _ in 0..=366 {
            let matches = match repeat {
                Repeat::Once => date == start,
                Repeat::Daily => true,
                Repeat::Weekly => date.weekday() == day,
                Repeat::Fortnight => first.until(date).map_err(|_| INVALID)?.get_days() % 14 == 0,
                Repeat::Monthly => date.day() == self.day,
                Repeat::Ordinal => {
                    date.nth_weekday_of_month(ordinal, day)
                        .map_err(|_| INVALID)?
                        == date
                }
                _ => unreachable!(),
            };
            if matches {
                let candidate = instant(date)?;
                if candidate.as_second() > after
                    && zone.to_datetime(candidate) == date.to_datetime(time)
                {
                    return Ok(Some(candidate.as_second()));
                }
            }
            if repeat == Repeat::Once {
                return Ok(None);
            }
            date = date.tomorrow().map_err(|_| INVALID)?;
        }
        Err(INVALID)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn at(s: &str) -> i64 {
        s.parse::<Timestamp>().unwrap().as_second()
    }
    #[test]
    fn fortnight_keeps_the_selected_week_even_when_the_start_is_in_the_past() {
        let now = at("2026-12-26T12:00Z");
        let schedule = Details::from_tool(
            json!({"title":"Check","instructions":"Review","repeat":"Every other week",
                "weekday":"Monday","date":"2026-12-21","time":"09:00"}),
            "UTC",
            now,
        )
        .unwrap();
        assert_eq!(schedule.next(now).unwrap(), Some(at("2027-01-04T09:00Z")));
    }

    #[test]
    fn fortnight_resolves_an_omitted_start_once_and_keeps_it_on_time_edits() {
        let now = at("2026-12-21T09:00Z");
        let schedule = |time| {
            Details::from_tool(
                json!({"title":"Check","instructions":"Review","repeat":"Every other week",
                    "weekday":"Monday","time":time}),
                "UTC",
                now,
            )
            .unwrap()
        };
        let mut later = schedule("10:00");
        assert_eq!(later.next(now).unwrap(), Some(at("2026-12-21T10:00Z")));
        later.time = "08:00".into();
        let tomorrow = at("2026-12-22T12:00Z");
        assert_eq!(later.next(tomorrow).unwrap(), Some(at("2027-01-04T08:00Z")));

        let mut earlier = schedule("08:00");
        assert_eq!(earlier.next(now).unwrap(), Some(at("2026-12-28T08:00Z")));
        earlier.time = "10:00".into();
        assert_eq!(
            earlier.next(tomorrow).unwrap(),
            Some(at("2026-12-28T10:00Z"))
        );
    }

    #[test]
    fn calendar_skips_gaps_and_nonexistent_dates_and_fires_once_per_fold() {
        let anchor = at("2026-01-01T00:00:00Z");
        let mut d = Details::from_tool(
            json!({"title":"Check","instructions":"Review","repeat":"Daily","time":"02:30"}),
            "America/New_York",
            anchor,
        )
        .unwrap();
        let next = |d: &Details, after: &str| d.next(at(after)).unwrap().unwrap();
        assert_eq!(next(&d, "2026-03-08T05:00Z"), at("2026-03-09T06:30Z"));
        d.time = "01:30".into();
        assert_eq!(next(&d, "2026-11-01T05:30Z"), at("2026-11-02T06:30Z"));
        d.zone = "UTC".into();
        d.repeat = Repeat::Monthly;
        d.day = 31;
        assert_eq!(next(&d, "2026-04-01T00:00Z"), at("2026-05-31T01:30Z"));
        // February and April have no 31st. London's March 31 is a gap.
        d.zone = "Europe/London".into();
        assert_eq!(next(&d, "2030-01-31T01:30Z"), at("2030-05-31T00:30Z"));
        d.zone = "UTC".into();
        d.repeat = Repeat::Fortnight;
        assert_eq!(next(&d, "2026-01-05T02:00Z"), at("2026-01-19T01:30Z"));
        d.repeat = Repeat::Ordinal;
        assert_eq!(next(&d, "2026-02-01T00:00Z"), at("2026-02-02T01:30Z"));
        d.week = "Last".into();
        d.weekday = "Friday".into();
        assert_eq!(next(&d, "2026-02-01T00:00Z"), at("2026-02-27T01:30Z"));
        d.repeat = Repeat::Weekly;
        assert_eq!(next(&d, "2026-02-01T00:00Z"), at("2026-02-06T01:30Z"));
        d.repeat = Repeat::Once;
        assert!(d.next(at("2026-02-01T00:00Z")).unwrap().is_none());
        d.repeat = Repeat::Hours;
        d.interval = 3;
        assert_eq!(next(&d, "2026-02-01T02:31Z"), at("2026-02-01T03:00Z"));
    }
}
