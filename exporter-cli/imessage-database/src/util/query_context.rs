/*!
 SQL filter state for message queries.
*/
use std::collections::BTreeSet;

use chrono::{Days, NaiveDate, NaiveTime, TimeDelta, TimeZone};

use crate::{
    error::query_context::QueryContextError,
    util::dates::{MESSAGES_EPOCH_UNIX_SECS, TIMESTAMP_FACTOR},
};

#[derive(Debug, Default, PartialEq, Eq)]
/// Filters applied to message count and stream queries.
pub struct QueryContext {
    /// Inclusive lower-bound timestamp for message dates.
    pub start: Option<i64>,
    /// Exclusive upper-bound timestamp for message dates.
    pub end: Option<i64>,
    /// Handle row IDs included in the query.
    pub selected_handle_ids: Option<BTreeSet<i32>>,
    /// Chat row IDs included in the query.
    pub selected_chat_ids: Option<BTreeSet<i32>>,
}

impl QueryContext {
    /// Set the inclusive lower-bound date from `YYYY-MM-DD`.
    ///
    /// Use midnight on that date in `zone` as the bound.
    ///
    /// # Example:
    ///
    /// ```
    /// use chrono::Utc;
    /// use imessage_database::util::query_context::QueryContext;
    ///
    /// let mut context = QueryContext::default();
    /// context.set_start("2023-01-01", &Utc);
    /// ```
    pub fn set_start<Tz: TimeZone>(
        &mut self,
        start: &str,
        zone: &Tz,
    ) -> Result<(), QueryContextError> {
        let timestamp = QueryContext::sanitize_date(start, zone)
            .ok_or(QueryContextError::InvalidDate(start.to_string()))?;
        self.start = Some(timestamp);
        Ok(())
    }

    /// Set the exclusive upper-bound date from `YYYY-MM-DD`.
    ///
    /// Use midnight on that date in `zone` as the bound.
    ///
    /// # Example:
    ///
    /// ```
    /// use chrono::Utc;
    /// use imessage_database::util::query_context::QueryContext;
    ///
    /// let mut context = QueryContext::default();
    /// context.set_end("2023-01-01", &Utc);
    /// ```
    pub fn set_end<Tz: TimeZone>(&mut self, end: &str, zone: &Tz) -> Result<(), QueryContextError> {
        let timestamp = QueryContext::sanitize_date(end, zone)
            .ok_or(QueryContextError::InvalidDate(end.to_string()))?;
        self.end = Some(timestamp);
        Ok(())
    }

    /// Set the handle row IDs included in the query.
    ///
    /// # Example:
    ///
    /// ```
    /// use std::collections::BTreeSet;
    /// use imessage_database::util::query_context::QueryContext;
    ///
    /// let mut context = QueryContext::default();
    /// context.set_selected_handle_ids(BTreeSet::from([1, 2, 3]));
    /// ```
    pub fn set_selected_handle_ids(&mut self, selected_handle_ids: BTreeSet<i32>) {
        self.selected_handle_ids = (!selected_handle_ids.is_empty()).then_some(selected_handle_ids);
    }

    /// Set the chat row IDs included in the query.
    ///
    /// # Example:
    ///
    /// ```
    /// use std::collections::BTreeSet;
    /// use imessage_database::util::query_context::QueryContext;
    ///
    /// let mut context = QueryContext::default();
    /// context.set_selected_chat_ids(BTreeSet::from([1, 2, 3]));
    /// ```
    pub fn set_selected_chat_ids(&mut self, selected_chat_ids: BTreeSet<i32>) {
        self.selected_chat_ids = (!selected_chat_ids.is_empty()).then_some(selected_chat_ids);
    }

    /// Parse `YYYY-MM-DD` as the Messages timestamp of midnight in `zone`.
    fn sanitize_date<Tz: TimeZone>(date: &str, zone: &Tz) -> Option<i64> {
        if date.len() < 9 {
            return None;
        }

        let year = date.get(0..4)?.parse::<i32>().ok()?;

        if !date.get(4..5)?.eq("-") {
            return None;
        }

        let month = date.get(5..7)?.parse::<u32>().ok()?;
        if month > 12 {
            return None;
        }

        if !date.get(7..8)?.eq("-") {
            return None;
        }

        let day = date.get(8..)?.parse::<u32>().ok()?;
        if day > 31 {
            return None;
        }

        let day_start = Self::start_of_day(NaiveDate::from_ymd_opt(year, month, day)?, zone)?;

        // Saturate so a date outside the nanosecond range still sorts before
        // or after every message.
        Some((day_start - MESSAGES_EPOCH_UNIX_SECS).saturating_mul(TIMESTAMP_FACTOR))
    }

    /// Find the Unix timestamp of the first instant of `date` in `zone`.
    ///
    /// Clocks that change at midnight can repeat or skip it. Use the first
    /// occurrence of a repeated midnight, and the end of the gap when midnight
    /// is skipped.
    fn start_of_day<Tz: TimeZone>(date: NaiveDate, zone: &Tz) -> Option<i64> {
        const STEP: TimeDelta = TimeDelta::minutes(15);

        let mut local = date.and_time(NaiveTime::MIN);
        // A zone that crosses the date line can skip the whole day
        let limit = local.checked_add_days(Days::new(2))?;
        while local < limit {
            if let Some(instant) = zone.from_local_datetime(&local).earliest() {
                return Some(instant.timestamp());
            }
            local = local.checked_add_signed(STEP)?;
        }
        None
    }

    /// `true` when any filter is set.
    ///
    /// # Example:
    ///
    /// ```
    /// use chrono::Utc;
    /// use imessage_database::util::query_context::QueryContext;
    ///
    /// let mut context = QueryContext::default();
    /// assert!(!context.has_filters());
    /// context.set_start("2023-01-01", &Utc);
    /// assert!(context.has_filters());
    /// ```
    #[must_use]
    pub fn has_filters(&self) -> bool {
        self.start.is_some()
            || self.end.is_some()
            || self.selected_chat_ids.is_some()
            || self.selected_handle_ids.is_some()
    }
}

#[cfg(test)]
mod use_tests {
    use chrono::prelude::*;

    use crate::util::{
        dates::{MESSAGES_EPOCH_UNIX_SECS, TIMESTAMP_FACTOR, format},
        query_context::QueryContext,
    };

    /// Use +05:30 to check midnight in the supplied zone rather than UTC or
    /// the host zone.
    fn zone() -> FixedOffset {
        FixedOffset::east_opt(5 * 3600 + 30 * 60).unwrap()
    }

    #[test]
    fn can_create_start() {
        let mut context = QueryContext::default();
        context.set_start("2020-01-01", &zone()).unwrap();

        let instant = DateTime::from_timestamp(
            (context.start.unwrap() / TIMESTAMP_FACTOR) + MESSAGES_EPOCH_UNIX_SECS,
            0,
        )
        .unwrap();

        assert_eq!(
            format(&instant.with_timezone(&zone())),
            "Jan 01, 2020 12:00:00 AM"
        );
        assert!(context.start.is_some());
        assert!(context.end.is_none());
        assert!(context.has_filters());
    }

    #[test]
    fn can_create_end() {
        let mut context = QueryContext::default();
        context.set_end("2020-01-01", &zone()).unwrap();

        let instant = DateTime::from_timestamp(
            (context.end.unwrap() / TIMESTAMP_FACTOR) + MESSAGES_EPOCH_UNIX_SECS,
            0,
        )
        .unwrap();

        assert_eq!(
            format(&instant.with_timezone(&zone())),
            "Jan 01, 2020 12:00:00 AM"
        );
        assert!(context.start.is_none());
        assert!(context.end.is_some());
        assert!(context.has_filters());
    }
}

#[cfg(test)]
mod id_tests {
    use std::collections::BTreeSet;

    use crate::util::query_context::QueryContext;

    #[test]
    fn test_can_set_selected_chat_ids() {
        let mut qc = QueryContext::default();
        qc.set_selected_chat_ids(BTreeSet::from([1, 2, 3]));

        assert_eq!(qc.selected_chat_ids, Some(BTreeSet::from([1, 2, 3])));
        assert!(qc.has_filters());
    }

    #[test]
    fn test_can_overwrite_selected_chat_ids_empty() {
        let mut qc = QueryContext::default();
        qc.set_selected_chat_ids(BTreeSet::from([1, 2, 3]));
        qc.set_selected_chat_ids(BTreeSet::new());

        assert_eq!(qc.selected_chat_ids, None);
        assert!(!qc.has_filters());
    }

    #[test]
    fn test_can_set_selected_handle_ids() {
        let mut qc = QueryContext::default();
        qc.set_selected_handle_ids(BTreeSet::from([1, 2, 3]));

        assert_eq!(qc.selected_handle_ids, Some(BTreeSet::from([1, 2, 3])));
        assert!(qc.has_filters());
    }

    #[test]
    fn test_can_overwrite_selected_handle_ids_empty() {
        let mut qc = QueryContext::default();
        qc.set_selected_handle_ids(BTreeSet::from([1, 2, 3]));
        qc.set_selected_handle_ids(BTreeSet::new());

        assert_eq!(qc.selected_handle_ids, None);
        assert!(!qc.has_filters());
    }
}

#[cfg(test)]
mod sanitize_tests {
    use chrono::{
        FixedOffset, MappedLocalTime, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Utc,
    };

    use crate::util::{
        dates::{MESSAGES_EPOCH_UNIX_SECS, TIMESTAMP_FACTOR},
        query_context::QueryContext,
    };

    #[test]
    fn can_reject_bad_short() {
        let res = QueryContext::sanitize_date("1-1-20", &Utc);
        assert!(res.is_none());
    }

    #[test]
    fn can_reject_bad_order() {
        let res = QueryContext::sanitize_date("01-01-2020", &Utc);
        assert!(res.is_none());
    }

    #[test]
    fn can_reject_bad_month() {
        let res = QueryContext::sanitize_date("2020-31-01", &Utc);
        assert!(res.is_none());
    }

    #[test]
    fn can_reject_bad_day() {
        let res = QueryContext::sanitize_date("2020-01-32", &Utc);
        assert!(res.is_none());
    }

    #[test]
    fn can_reject_day_missing_from_month() {
        let res = QueryContext::sanitize_date("2021-02-29", &Utc);
        assert!(res.is_none());
    }

    #[test]
    fn dates_outside_nanosecond_range_saturate() {
        assert_eq!(
            QueryContext::sanitize_date("9999-12-31", &Utc),
            Some(i64::MAX)
        );
        assert_eq!(
            QueryContext::sanitize_date("0001-01-01", &Utc),
            Some(i64::MIN)
        );
    }

    /// A zone at UTC-3 that moves to UTC-2 at midnight on 2018-11-04, as Sao
    /// Paulo did, and back at midnight on 2019-02-17.
    #[derive(Clone, Copy, Debug)]
    struct MidnightShift;

    fn hours_west(hours: i32) -> FixedOffset {
        FixedOffset::west_opt(hours * 3600).unwrap()
    }

    impl TimeZone for MidnightShift {
        type Offset = FixedOffset;

        fn from_offset(_: &FixedOffset) -> Self {
            Self
        }

        fn offset_from_local_datetime(
            &self,
            local: &NaiveDateTime,
        ) -> MappedLocalTime<FixedOffset> {
            let candidates: Vec<FixedOffset> = [hours_west(2), hours_west(3)]
                .into_iter()
                .filter(|offset| self.offset_from_utc_datetime(&(*local - *offset)) == *offset)
                .collect();
            match candidates[..] {
                [] => MappedLocalTime::None,
                [only] => MappedLocalTime::Single(only),
                [first, second, ..] => MappedLocalTime::Ambiguous(first, second),
            }
        }

        fn offset_from_utc_datetime(&self, utc: &NaiveDateTime) -> FixedOffset {
            let at = |year, month, day, hour| {
                NaiveDate::from_ymd_opt(year, month, day)
                    .unwrap()
                    .and_hms_opt(hour, 0, 0)
                    .unwrap()
            };
            if *utc >= at(2018, 11, 4, 3) && *utc < at(2019, 2, 17, 2) {
                hours_west(2)
            } else {
                hours_west(3)
            }
        }

        fn offset_from_local_date(&self, local: &NaiveDate) -> MappedLocalTime<FixedOffset> {
            self.offset_from_local_datetime(&local.and_time(NaiveTime::MIN))
        }

        fn offset_from_utc_date(&self, utc: &NaiveDate) -> FixedOffset {
            self.offset_from_utc_datetime(&utc.and_time(NaiveTime::MIN))
        }
    }

    #[test]
    fn day_without_midnight_starts_after_the_gap() {
        // 00:00 to 01:00 does not exist, so the day starts at 03:00 UTC.
        let expected = Utc.with_ymd_and_hms(2018, 11, 4, 3, 0, 0).unwrap();
        assert_eq!(
            QueryContext::sanitize_date("2018-11-04", &MidnightShift),
            Some((expected.timestamp() - MESSAGES_EPOCH_UNIX_SECS) * TIMESTAMP_FACTOR)
        );
    }

    #[test]
    fn repeated_midnight_uses_first_occurrence() {
        /// A zone where every local time occurs twice, one hour apart.
        #[derive(Clone, Copy, Debug)]
        struct Repeated;

        impl TimeZone for Repeated {
            type Offset = FixedOffset;

            fn from_offset(_: &FixedOffset) -> Self {
                Self
            }

            fn offset_from_local_datetime(
                &self,
                _: &NaiveDateTime,
            ) -> MappedLocalTime<FixedOffset> {
                MappedLocalTime::Ambiguous(hours_west(4), hours_west(5))
            }

            fn offset_from_utc_datetime(&self, _: &NaiveDateTime) -> FixedOffset {
                hours_west(4)
            }

            fn offset_from_local_date(&self, _: &NaiveDate) -> MappedLocalTime<FixedOffset> {
                MappedLocalTime::Ambiguous(hours_west(4), hours_west(5))
            }

            fn offset_from_utc_date(&self, _: &NaiveDate) -> FixedOffset {
                hours_west(4)
            }
        }

        let expected = Utc.with_ymd_and_hms(2020, 11, 1, 4, 0, 0).unwrap();
        assert_eq!(
            QueryContext::sanitize_date("2020-11-01", &Repeated),
            Some((expected.timestamp() - MESSAGES_EPOCH_UNIX_SECS) * TIMESTAMP_FACTOR)
        );
    }

    #[test]
    fn can_reject_bad_data() {
        let res = QueryContext::sanitize_date("2020-AB-CD", &Utc);
        assert!(res.is_none());
    }

    #[test]
    fn can_reject_wrong_hyphen() {
        let res = QueryContext::sanitize_date("2020–01–01", &Utc);
        assert!(res.is_none());
    }
}
