/**
 * ConnectionManager
 * Manages per-connection drizzle instances and SemanticLayerCompilers.
 * On startup, loads all connections/schemas/cubes from DB, compiles, and registers.
 */

import { SemanticLayerCompiler } from 'drizzle-cube/server'
import type { Cube, DrizzleDatabase } from 'drizzle-cube/server'
import { eq } from 'drizzle-orm'
import { connections, cubeDefinitions, schemaFiles } from '../../schema'
import { maybeDecrypt } from '../auth/encryption'
import { compileCube, compileSchema } from './cube-compiler'
import { createDriver } from './driver-factory'
import { reportError } from './telemetry'

interface ManagedConnection {
  connectionId: number
  client: any
  drizzle: DrizzleDatabase
  semanticLayer: SemanticLayerCompiler
  schemaExports: Record<string, Record<string, any>>
  schemaSources: Record<string, string>
  engineType: string
  provider: string
  cleanup: () => Promise<void>
}

class ConnectionManager {
  private connections = new Map<number, ManagedConnection>()
  private _compiling = false
  private _compilationProgress: { current: number; total: number; label: string } | null = null

  /** Whether background compilation is in progress */
  get isCompiling(): boolean {
    return this._compiling
  }

  /** Current compilation progress (null if not compiling) */
  get compilationProgress(): { current: number; total: number; label: string } | null {
    return this._compiling ? this._compilationProgress : null
  }

  /**
   * Initialize all active connections from the database (fast — no compilation).
   */
  async initializeConnections(db: any): Promise<void> {
    const activeConnections = await db
      .select()
      .from(connections)
      .where(eq(connections.isActive, true))

    for (const conn of activeConnections) {
      try {
        await this.createConnection(conn.id, conn.connectionString, conn.engineType, conn.provider)
      } catch (err) {
        console.error(`Failed to initialize connection ${conn.id} (${conn.name}):`, err)
        reportError('Failed to initialize connection', err, { 'drizby.connection.id': conn.id })
      }
    }
  }

  /**
   * Initialize connections and compile all in the background.
   * Server can start accepting requests before compilation finishes.
   */
  async initialize(db: any): Promise<void> {
    await this.initializeConnections(db)
    // Fire and forget — compilation runs in background
    this.compileAll(db).catch(err => {
      console.error('Background compilation failed:', err)
      reportError('Background compilation failed', err)
    })
  }

  /**
   * Create a managed connection entry (drizzle + semantic layer).
   */
  async createConnection(
    connectionId: number,
    connectionString: string,
    engineType: string,
    provider?: string | null
  ): Promise<ManagedConnection> {
    // Clean up existing if re-creating
    if (this.connections.has(connectionId)) {
      await this.remove(connectionId)
    }

    const decryptedConnectionString = await maybeDecrypt(connectionString)
    const driver = await createDriver(engineType, decryptedConnectionString, provider)

    const semanticLayer = new SemanticLayerCompiler({
      drizzle: driver.db,
      engineType: driver.engineType as any,
    })

    const managed: ManagedConnection = {
      connectionId,
      client: driver.client,
      drizzle: driver.db,
      semanticLayer,
      schemaExports: {},
      schemaSources: {},
      engineType: driver.engineType,
      provider: provider || engineType,
      cleanup: driver.cleanup,
    }

    this.connections.set(connectionId, managed)
    return managed
  }

  /**
   * Remove and clean up a connection.
   */
  async remove(connectionId: number): Promise<void> {
    const managed = this.connections.get(connectionId)
    if (!managed) return

    try {
      await managed.cleanup()
    } catch {}

    this.connections.delete(connectionId)
  }

  /**
   * Get a managed connection by ID.
   */
  get(connectionId: number): ManagedConnection | undefined {
    return this.connections.get(connectionId)
  }

  /**
   * Get semantic layer for a connection ID.
   */
  getSemanticLayer(connectionId: number): SemanticLayerCompiler | undefined {
    return this.connections.get(connectionId)?.semanticLayer
  }

  /**
   * Get all managed connection IDs.
   */
  getConnectionIds(): number[] {
    return [...this.connections.keys()]
  }

  /**
   * Compile all schema files and cube definitions from the database.
   */
  async compileAll(db: any): Promise<void> {
    this._compiling = true
    this._compilationProgress = { current: 0, total: 0, label: 'Loading...' }

    try {
      await this._compileAllInner(db)
    } finally {
      this._compiling = false
      this._compilationProgress = null
    }
  }

  private async _compileAllInner(db: any): Promise<void> {
    // Load all schema files
    const allSchemaFiles = await db.select().from(schemaFiles)

    // Group by connection
    const schemasByConnection = new Map<number, typeof allSchemaFiles>()
    for (const sf of allSchemaFiles) {
      const list = schemasByConnection.get(sf.connectionId) || []
      list.push(sf)
      schemasByConnection.set(sf.connectionId, list)
    }

    const totalItems = allSchemaFiles.length
    let compiled = 0

    // Compile schemas per connection
    for (const [connectionId, schemas] of schemasByConnection) {
      const managed = this.connections.get(connectionId)
      if (!managed) continue

      for (const sf of schemas) {
        // Yield event loop so HTTP requests aren't blocked by synchronous TS compilation
        await new Promise(resolve => setTimeout(resolve, 0))
        compiled++
        this._compilationProgress = {
          current: compiled,
          total: totalItems,
          label: `Compiling schema: ${sf.name}`,
        }
        try {
          const result = await compileSchema(sf.sourceCode, true)
          if (result.errors.length === 0) {
            const name = sf.name.replace(/\.ts$/, '')
            managed.schemaExports[name] = result.exports
            managed.schemaSources[name] = sf.sourceCode
            // Update compiledAt in DB
            await db
              .update(schemaFiles)
              .set({ compiledAt: new Date(), compilationErrors: null })
              .where(eq(schemaFiles.id, sf.id))
          } else {
            await db
              .update(schemaFiles)
              .set({ compilationErrors: result.errors })
              .where(eq(schemaFiles.id, sf.id))
            console.error(`Schema ${sf.name} compilation errors:`, result.errors)
          }
        } catch (err: any) {
          console.error(`Schema ${sf.name} compilation failed:`, err.message)
          await db
            .update(schemaFiles)
            .set({ compilationErrors: [{ message: err.message }] })
            .where(eq(schemaFiles.id, sf.id))
        }
      }
    }

    // Load and compile all cube definitions
    const allCubeDefs = await db
      .select()
      .from(cubeDefinitions)
      .where(eq(cubeDefinitions.isActive, true))

    const totalAll = totalItems + allCubeDefs.length

    for (const cubeDef of allCubeDefs) {
      if (!cubeDef.sourceCode) continue

      const managed = this.connections.get(cubeDef.connectionId)
      if (!managed) continue

      // Yield event loop so HTTP requests aren't blocked by synchronous TS compilation
      await new Promise(resolve => setTimeout(resolve, 0))
      compiled++
      this._compilationProgress = {
        current: compiled,
        total: totalAll,
        label: `Compiling cube: ${cubeDef.name}`,
      }

      try {
        const result = await compileCube(
          cubeDef.sourceCode,
          managed.schemaExports,
          managed.schemaSources,
          true
        )
        if (result.errors.length === 0) {
          // Find exported cubes and register them
          const registeredCubes = this.registerExportedCubes(result.exports, managed)
          await db
            .update(cubeDefinitions)
            .set({
              compiledAt: new Date(),
              compilationErrors: null,
              definition:
                registeredCubes.length > 0 ? { cubes: registeredCubes.map(c => c.name) } : null,
            })
            .where(eq(cubeDefinitions.id, cubeDef.id))
        } else {
          await db
            .update(cubeDefinitions)
            .set({ compilationErrors: result.errors })
            .where(eq(cubeDefinitions.id, cubeDef.id))
          console.error(`Cube ${cubeDef.name} compilation errors:`, result.errors)
        }
      } catch (err: any) {
        console.error(`Cube ${cubeDef.name} compilation failed:`, err.message)
        await db
          .update(cubeDefinitions)
          .set({ compilationErrors: [{ message: err.message }] })
          .where(eq(cubeDefinitions.id, cubeDef.id))
      }
    }
  }

  /**
   * Compile a single schema file and update the managed connection's exports.
   */
  async compileSchemaFile(
    connectionId: number,
    name: string,
    sourceCode: string
  ): Promise<{ errors: any[] }> {
    const managed = this.connections.get(connectionId)
    if (!managed) return { errors: [{ message: `Connection ${connectionId} not found` }] }

    const result = await compileSchema(sourceCode)
    if (result.errors.length === 0) {
      const normalizedName = name.replace(/\.ts$/, '')
      managed.schemaExports[normalizedName] = result.exports
      managed.schemaSources[normalizedName] = sourceCode
    }
    return { errors: result.errors }
  }

  /**
   * Unregister a cube by name from the semantic layer.
   */
  unregisterCube(connectionId: number, cubeName: string): boolean {
    const managed = this.connections.get(connectionId)
    if (!managed) return false
    managed.semanticLayer.unregisterCube(cubeName)
    return true
  }

  /**
   * Compile a single cube definition and register its cubes.
   */
  async compileCubeDefinition(
    connectionId: number,
    sourceCode: string
  ): Promise<{ cubes: string[]; errors: any[] }> {
    const managed = this.connections.get(connectionId)
    if (!managed)
      return { cubes: [], errors: [{ message: `Connection ${connectionId} not found` }] }

    const result = await compileCube(sourceCode, managed.schemaExports, managed.schemaSources)
    if (result.errors.length > 0) {
      return { cubes: [], errors: result.errors }
    }

    const registered = this.registerExportedCubes(result.exports, managed)
    return { cubes: registered.map(c => c.name), errors: [] }
  }

  /**
   * Find and register all Cube objects from compiled exports.
   */
  private isCube(value: any): value is Cube {
    return (
      value &&
      typeof value === 'object' &&
      value.name &&
      value.dimensions &&
      value.measures &&
      value.sql
    )
  }

  private registerExportedCubes(exports: Record<string, any>, managed: ManagedConnection): Cube[] {
    const registered: Cube[] = []
    const seen = new Set<string>()

    const tryRegister = (cube: Cube) => {
      if (seen.has(cube.name)) return
      seen.add(cube.name)
      try {
        managed.semanticLayer.registerCube(cube)
        registered.push(cube)
      } catch (err: any) {
        console.error(`Failed to register cube ${cube.name}:`, err.message)
      }
    }

    for (const value of Object.values(exports)) {
      if (this.isCube(value)) {
        tryRegister(value)
      } else if (Array.isArray(value)) {
        for (const item of value) {
          if (this.isCube(item)) tryRegister(item)
        }
      }
    }

    return registered
  }
}

// Singleton instance
export const connectionManager = new ConnectionManager()
