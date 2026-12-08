use std::io::Result;
fn main() -> Result<()> {
    let mut config = prost_build::Config::new();
    config.type_attribute(".", "#[derive(serde::Serialize, serde::Deserialize)]");
    config.type_attribute(".", "#[serde(rename_all = \"camelCase\")]");
    config.include_file("_gtfs_realtime.rs");
    config.compile_protos(&["protobuf/gtfs-realtime.proto"], &["protobuf/"])?;

    let mut config = prost_build::Config::new();
    for name in [
        "BikesAllowed",
        "Direction",
        "RouteType",
        "WheelchairBoarding",
    ] {
        config.extern_path(
            format!(".zet.v1.{name}"),
            format!("crate::proto::gtfs_schedule::data::{name}"),
        );
    }
    config.extern_path(
        ".zet.v1.NoticeSeverity",
        "crate::admin::settings::NoticeSeverity",
    );
    config.extern_path(
        ".zet.v1.ToastType",
        "crate::server::routes::v1::admin_notifications::ToastType",
    );
    // Clippy checks the generated code. `prost` does not derive `Eq` for these.
    for name in [
        "ConnectionCounts",
        "NoticeList",
        "RouteList",
        "StopDepartures",
        "StopTrips",
        "TripList",
        "TripStopTimes",
    ] {
        config.type_attribute(format!(".zet.v1.{name}"), "#[derive(Eq)]");
    }
    config.compile_protos(
        &[
            "protobuf/zet/v1/api.proto",
            "protobuf/zet/v1/websocket.proto",
        ],
        &["protobuf/"],
    )?;

    build_info_build::build_script();

    println!("cargo:rerun-if-changed=protobuf");
    // Rerun build if sql migrations change
    println!("cargo:rerun-if-changed=migrations");

    Ok(())
}
