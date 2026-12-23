#[cfg(test)]
mod exclude_recoverable_tests {
    use chrono::Utc;
    use std::collections::BTreeSet;

    use crate::{
        tables::messages::Message,
        util::{dates::TIMESTAMP_FACTOR, query_context::QueryContext},
    };

    const DATE: &str = "CASE WHEN m.date >= 1000000000000 THEN m.date / 1000000000 ELSE m.date END";

    #[test]
    fn can_generate_filter_statement_empty() {
        let context = QueryContext::default();

        let statement = Message::generate_filter_statement(&context, false);
        assert_eq!(statement, "");
    }

    #[test]
    fn can_generate_filter_statement_start() {
        let mut context = QueryContext::default();
        context.set_start("2020-01-01", &Utc).unwrap();
        let start = context.start.unwrap() / TIMESTAMP_FACTOR;

        let statement = Message::generate_filter_statement(&context, false);
        assert_eq!(statement, format!("WHERE  {DATE} >= {start}"));
    }

    #[test]
    fn can_generate_filter_statement_end() {
        let mut context = QueryContext::default();
        context.set_end("2020-01-01", &Utc).unwrap();
        let end = context.end.unwrap() / TIMESTAMP_FACTOR;

        let statement = Message::generate_filter_statement(&context, false);
        assert_eq!(statement, format!("WHERE  {DATE} < {end}"));
    }

    #[test]
    fn can_generate_filter_statement_start_end() {
        let mut context = QueryContext::default();
        context.set_start("2020-01-01", &Utc).unwrap();
        context.set_end("2020-02-02", &Utc).unwrap();
        let start = context.start.unwrap() / TIMESTAMP_FACTOR;
        let end = context.end.unwrap() / TIMESTAMP_FACTOR;

        let statement = Message::generate_filter_statement(&context, false);
        assert_eq!(
            statement,
            format!("WHERE  {DATE} >= {start} AND  {DATE} < {end}")
        );
    }

    #[test]
    fn can_generate_filter_statement_chat_ids() {
        let mut context = QueryContext::default();
        context.set_selected_chat_ids(BTreeSet::from([1, 2, 3]));

        let statement = Message::generate_filter_statement(&context, false);
        assert_eq!(statement, "WHERE  c.chat_id IN (1, 2, 3)");
    }

    #[test]
    fn can_generate_filter_statement_start_end_chat_ids() {
        let mut context = QueryContext::default();
        context.set_start("2020-01-01", &Utc).unwrap();
        context.set_end("2020-02-02", &Utc).unwrap();
        context.set_selected_chat_ids(BTreeSet::from([1, 2, 3]));
        let start = context.start.unwrap() / TIMESTAMP_FACTOR;
        let end = context.end.unwrap() / TIMESTAMP_FACTOR;

        let statement = Message::generate_filter_statement(&context, false);
        assert_eq!(
            statement,
            format!("WHERE  {DATE} >= {start} AND  {DATE} < {end} AND  c.chat_id IN (1, 2, 3)")
        );
    }

    #[test]
    fn can_create_invalid_start() {
        let mut context = QueryContext::default();
        assert!(context.set_start("2020-13-32", &Utc).is_err());
        assert!(!context.has_filters());

        let statement = Message::generate_filter_statement(&context, false);
        assert_eq!(statement, "");
    }

    #[test]
    fn can_create_invalid_end() {
        let mut context = QueryContext::default();
        assert!(context.set_end("fake", &Utc).is_err());
        assert!(!context.has_filters());

        let statement = Message::generate_filter_statement(&context, false);
        assert_eq!(statement, "");
    }

    #[test]
    fn can_generate_filter_statement_with_empty_chat_ids() {
        let mut context = QueryContext::default();
        context.set_selected_chat_ids(BTreeSet::new());

        let statement = Message::generate_filter_statement(&context, false);
        assert_eq!(statement, "");
    }

    #[test]
    fn can_generate_filter_statement_boundary_dates() {
        let mut context = QueryContext::default();
        context.set_start("1800-01-01", &Utc).unwrap();
        context.set_end("2200-01-01", &Utc).unwrap();

        let statement = Message::generate_filter_statement(&context, false);
        assert!(statement.contains(&format!("{DATE} >= ")));
        assert!(statement.contains(&format!("{DATE} < ")));
    }
}

#[cfg(test)]
mod include_recoverable_tests {
    use chrono::Utc;
    use std::collections::BTreeSet;

    use crate::{
        tables::messages::Message,
        util::{dates::TIMESTAMP_FACTOR, query_context::QueryContext},
    };

    const DATE: &str = "CASE WHEN m.date >= 1000000000000 THEN m.date / 1000000000 ELSE m.date END";

    #[test]
    fn can_generate_filter_statement_chat_ids() {
        let mut context = QueryContext::default();
        context.set_selected_chat_ids(BTreeSet::from([1, 2, 3]));

        let statement = Message::generate_filter_statement(&context, true);
        assert_eq!(
            statement,
            "WHERE  (c.chat_id IN (1, 2, 3) OR d.chat_id IN (1, 2, 3))"
        );
    }

    #[test]
    fn can_generate_filter_statement_start_end_chat_ids() {
        let mut context = QueryContext::default();
        context.set_start("2020-01-01", &Utc).unwrap();
        context.set_end("2020-02-02", &Utc).unwrap();
        context.set_selected_chat_ids(BTreeSet::from([1, 2, 3]));
        let start = context.start.unwrap() / TIMESTAMP_FACTOR;
        let end = context.end.unwrap() / TIMESTAMP_FACTOR;

        let statement = Message::generate_filter_statement(&context, true);
        assert_eq!(
            statement,
            format!(
                "WHERE  {DATE} >= {start} AND  {DATE} < {end} AND  (c.chat_id IN (1, 2, 3) OR d.chat_id IN (1, 2, 3))"
            )
        );
    }
}

#[cfg(test)]
mod guid_query_tests {
    use std::env::current_dir;

    use crate::tables::{capabilities::Capabilities, messages::Message, table::get_connection};

    #[test]
    fn test_cant_query_bad_guid() {
        let db_path = current_dir()
            .unwrap()
            .parent()
            .unwrap()
            .join("imessage-database/test_data/db/test.db");
        let conn = get_connection(&db_path).unwrap();

        let capabilities = Capabilities::determine(&conn).unwrap();

        let message = Message::from_guid("fake-guid", &conn, &capabilities);

        assert!(message.is_err());
    }

    #[test]
    fn test_can_query_guid() {
        let db_path = current_dir()
            .unwrap()
            .parent()
            .unwrap()
            .join("imessage-database/test_data/db/test.db");
        let conn = get_connection(&db_path).unwrap();

        let capabilities = Capabilities::determine(&conn).unwrap();

        let message =
            Message::from_guid("0355C6E1-D0C8-4212-AA87-DD8AE4FD1203", &conn, &capabilities)
                .unwrap();

        println!("{message:#?}");
        assert!(!message.components.is_empty());
    }
}

#[cfg(test)]
mod date_range_tests {
    use chrono::{FixedOffset, TimeZone};
    use rusqlite::Connection;

    use crate::{
        tables::{capabilities::Capabilities, messages::Message},
        test_support::schema_db,
        util::{
            dates::{MESSAGES_EPOCH_UNIX_SECS, TIMESTAMP_FACTOR},
            query_context::QueryContext,
        },
    };

    fn zone() -> FixedOffset {
        FixedOffset::west_opt(5 * 3600).unwrap()
    }

    /// Seconds since the Messages epoch for a wall-clock time in [`zone`].
    fn seconds(year: i32, month: u32, day: u32, hour: u32, minute: u32, second: u32) -> i64 {
        zone()
            .with_ymd_and_hms(year, month, day, hour, minute, second)
            .unwrap()
            .timestamp()
            - MESSAGES_EPOCH_UNIX_SECS
    }

    /// Messages on either side of both ends of 2017-02-15 through 2017-12-31.
    fn boundary_messages() -> [(&'static str, i64); 4] {
        [
            ("before", seconds(2017, 2, 14, 23, 59, 59)),
            ("first", seconds(2017, 2, 15, 0, 0, 0)),
            ("last", seconds(2017, 12, 31, 23, 59, 59)),
            ("after", seconds(2018, 1, 1, 0, 0, 0)),
        ]
    }

    fn insert(db: &Connection, guid: &str, date: i64) {
        db.execute(
            "INSERT INTO message (guid, date, is_from_me) VALUES (?1, ?2, 0)",
            (guid, date),
        )
        .unwrap();
        db.execute(
            "INSERT INTO chat_message_join (chat_id, message_id) VALUES (1, ?1)",
            [db.last_insert_rowid()],
        )
        .unwrap();
    }

    fn exported(db: &Connection, start: Option<&str>, end: Option<&str>) -> Vec<String> {
        let mut context = QueryContext::default();
        if let Some(start) = start {
            context.set_start(start, &zone()).unwrap();
        }
        if let Some(end) = end {
            context.set_end(end, &zone()).unwrap();
        }

        let capabilities = Capabilities::determine(db).unwrap();
        let mut statement = Message::stream_rows(db, &capabilities, &context).unwrap();
        let guids: Vec<String> = Message::rows(&mut statement, [])
            .unwrap()
            .map(|message| message.unwrap().guid)
            .collect();

        let count = Message::get_count(db, &capabilities, &context).unwrap();
        assert_eq!(usize::try_from(count).unwrap(), guids.len());
        guids
    }

    fn assert_boundaries(db: &Connection) {
        assert_eq!(
            exported(db, Some("2017-02-15"), None),
            ["first", "last", "after"]
        );
        assert_eq!(
            exported(db, None, Some("2018-01-01")),
            ["before", "first", "last"]
        );
        assert_eq!(
            exported(db, Some("2017-02-15"), Some("2018-01-01")),
            ["first", "last"]
        );
        assert_eq!(
            exported(db, Some("0001-01-01"), Some("9999-12-31")).len(),
            4
        );
        assert!(exported(db, Some("2019-01-01"), None).is_empty());
        assert!(exported(db, None, Some("2016-01-01")).is_empty());
    }

    #[test]
    fn date_range_matches_second_timestamps() {
        let db = schema_db(false, false, false);
        for (guid, date) in boundary_messages() {
            insert(&db, guid, date);
        }
        assert_boundaries(&db);
    }

    #[test]
    fn date_range_matches_nanosecond_timestamps() {
        let db = schema_db(false, false, false);
        for (guid, date) in boundary_messages() {
            // Sub-second precision must not move a message across a boundary
            insert(&db, guid, date * TIMESTAMP_FACTOR + 999_999_999);
        }
        assert_boundaries(&db);
    }

    #[test]
    fn date_range_matches_mixed_timestamps() {
        let db = schema_db(false, false, false);
        for (index, (guid, date)) in boundary_messages().into_iter().enumerate() {
            let factor = if index < 2 { 1 } else { TIMESTAMP_FACTOR };
            insert(&db, guid, date * factor);
        }
        assert_boundaries(&db);
    }
}
