import type { MergeIpcService } from "electron-ipc-decorator"
import { createServices } from "electron-ipc-decorator"

import { AppService } from "./services/app"
import { AuthService } from "./services/auth"
import { DbService } from "./services/db"
import { DebugService } from "./services/debug"
import { DiscoverService } from "./services/discover"
import { DockService } from "./services/dock"
import { IntegrationService } from "./services/integration"
import { LocalReadingService } from "./services/local-reading"
import { MenuService } from "./services/menu"
import { MigrationService } from "./services/migration"
import { ReaderService } from "./services/reader"
import { SettingService } from "./services/setting"
import { SyncService } from "./services/sync"
import { TranslationIpcService } from "./services/translation"
import { VocabIpcService } from "./services/vocab"
import { XIpcService } from "./services/x"

// Initialize all services
const services = createServices([
  AppService,
  AuthService,
  DebugService,
  DiscoverService,
  DockService,
  MenuService,
  ReaderService,
  SettingService,
  IntegrationService,
  LocalReadingService,
  DbService,
  MigrationService,
  SyncService,
  TranslationIpcService,
  VocabIpcService,
  XIpcService,
])
// Extract method types automatically from services
export type IpcServices = MergeIpcService<typeof services>

// Initialize all services (this will register all IPC handlers)
export function initializeIpcServices() {
  // Services are already initialized in the services constant above
  console.info("IPC services initialized")
  void services
}
