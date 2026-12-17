// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "SuhuiCore",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "SuhuiCore", targets: ["SuhuiCore"])],
    targets: [
        .target(name: "SuhuiCore", linkerSettings: [.linkedLibrary("sqlite3")]),
        .testTarget(name: "SuhuiCoreTests", dependencies: ["SuhuiCore"]),
    ]
)
