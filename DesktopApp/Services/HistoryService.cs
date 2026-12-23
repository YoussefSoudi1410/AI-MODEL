using System.IO;
using System.Text;
using System.Windows.Media.Imaging;
using DesktopApp.Models;
using Microsoft.Data.Sqlite;

namespace DesktopApp.Services;

public sealed class HistoryService
{
    private readonly string _dataDir;
    private readonly string _thumbsDir;
    private readonly string _dbPath;
    private readonly string _connectionString;
    private readonly SemaphoreSlim _initLock = new(1, 1);
    private bool _initialized;

    public string DataDirectory => _dataDir;
    public string ThumbnailsDirectory => _thumbsDir;
    public string DatabasePath => _dbPath;

    public HistoryService()
    {
        _dataDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "GenerativeArtStudio");
        _thumbsDir = Path.Combine(_dataDir, "thumbnails");
        _dbPath = Path.Combine(_dataDir, "history.db");
        _connectionString = new SqliteConnectionStringBuilder
        {
            DataSource = _dbPath,
            Mode = SqliteOpenMode.ReadWriteCreate,
            Cache = SqliteCacheMode.Shared
        }.ToString();
    }

    public async Task InitializeAsync()
    {
        if (_initialized) return;
        await _initLock.WaitAsync();
        try
        {
            if (_initialized) return;

            Directory.CreateDirectory(_dataDir);
            Directory.CreateDirectory(_thumbsDir);

            await Task.Run(() =>
            {
                using var conn = OpenConnection();
                using var cmd = conn.CreateCommand();
                cmd.CommandText = @"
                    PRAGMA journal_mode = WAL;
                    PRAGMA synchronous = NORMAL;

                    CREATE TABLE IF NOT EXISTS history_items (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        title TEXT NOT NULL,
                        created_at TEXT NOT NULL,
                        mode TEXT NOT NULL,
                        style_name TEXT NOT NULL,
                        color_theme TEXT NOT NULL,
                        source_image_path TEXT NOT NULL,
                        output_path TEXT,
                        thumbnail_path TEXT NOT NULL,
                        parameters_json TEXT NOT NULL,
                        render_time_ms INTEGER NOT NULL DEFAULT 0,
                        is_favorite INTEGER NOT NULL DEFAULT 0
                    );

                    CREATE INDEX IF NOT EXISTS idx_history_fav_id
                        ON history_items (is_favorite DESC, id DESC);

                    CREATE INDEX IF NOT EXISTS idx_history_mode_style
                        ON history_items (mode, style_name);
                ";
                cmd.ExecuteNonQuery();
            });

            _initialized = true;
        }
        finally
        {
            _initLock.Release();
        }
    }

    public async Task<string> SaveThumbnailFromBytesAsync(byte[] imageBytes, int decodeWidth = 200)
    {
        await InitializeAsync();
        return await Task.Run(() =>
        {
            try
            {
                var fileName = $"thumb_{DateTime.UtcNow:yyyyMMdd_HHmmss}_{Guid.NewGuid().ToString("N")[..8]}.jpg";
                var fullPath = Path.Combine(_thumbsDir, fileName);

                using var ms = new MemoryStream(imageBytes);
                var bmp = new BitmapImage();
                bmp.BeginInit();
                bmp.CacheOption = BitmapCacheOption.OnLoad;
                bmp.DecodePixelWidth = decodeWidth;
                bmp.StreamSource = ms;
                bmp.EndInit();
                bmp.Freeze();

                WriteJpeg(bmp, fullPath);
                return fullPath;
            }
            catch
            {
                return string.Empty;
            }
        });
    }

    public async Task<string> SaveThumbnailFromFileAsync(string sourcePath, int decodeWidth = 200)
    {
        await InitializeAsync();
        if (string.IsNullOrWhiteSpace(sourcePath) || !File.Exists(sourcePath))
            return string.Empty;

        return await Task.Run(() =>
        {
            try
            {
                var fileName = $"thumb_{DateTime.UtcNow:yyyyMMdd_HHmmss}_{Guid.NewGuid().ToString("N")[..8]}.jpg";
                var fullPath = Path.Combine(_thumbsDir, fileName);

                var bmp = new BitmapImage();
                bmp.BeginInit();
                bmp.CacheOption = BitmapCacheOption.OnLoad;
                bmp.DecodePixelWidth = decodeWidth;
                bmp.UriSource = new Uri(sourcePath, UriKind.Absolute);
                bmp.EndInit();
                bmp.Freeze();

                WriteJpeg(bmp, fullPath);
                return fullPath;
            }
            catch
            {
                return string.Empty;
            }
        });
    }

    public async Task<long> AddItemAsync(HistoryItem item)
    {
        await InitializeAsync();
        return await Task.Run(() =>
        {
            using var conn = OpenConnection();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = @"
                INSERT INTO history_items (
                    title,
                    created_at,
                    mode,
                    style_name,
                    color_theme,
                    source_image_path,
                    output_path,
                    thumbnail_path,
                    parameters_json,
                    render_time_ms,
                    is_favorite
                ) VALUES (
                    $title,
                    $created_at,
                    $mode,
                    $style_name,
                    $color_theme,
                    $source_image_path,
                    $output_path,
                    $thumbnail_path,
                    $parameters_json,
                    $render_time_ms,
                    $is_favorite
                );
                SELECT last_insert_rowid();
            ";

            cmd.Parameters.AddWithValue("$title", item.Title ?? string.Empty);
            cmd.Parameters.AddWithValue("$created_at",
                string.IsNullOrWhiteSpace(item.CreatedAt) ? DateTimeOffset.UtcNow.ToString("O") : item.CreatedAt);
            cmd.Parameters.AddWithValue("$mode", item.Mode ?? "Static & Vector");
            cmd.Parameters.AddWithValue("$style_name", item.StyleName ?? string.Empty);
            cmd.Parameters.AddWithValue("$color_theme", item.ColorTheme ?? string.Empty);
            cmd.Parameters.AddWithValue("$source_image_path", item.SourceImagePath ?? string.Empty);
            cmd.Parameters.AddWithValue("$output_path", (object?)item.OutputPath ?? DBNull.Value);
            cmd.Parameters.AddWithValue("$thumbnail_path", item.ThumbnailPath ?? string.Empty);
            cmd.Parameters.AddWithValue("$parameters_json", item.ParametersJson ?? "{}");
            cmd.Parameters.AddWithValue("$render_time_ms", item.RenderTimeMs);
            cmd.Parameters.AddWithValue("$is_favorite", item.IsFavorite ? 1 : 0);

            var scalar = cmd.ExecuteScalar();
            var id = scalar is long l ? l : Convert.ToInt64(scalar);
            item.Id = id;
            return id;
        });
    }

    public async Task UpdateOutputPathAsync(long id, string outputPath)
    {
        if (id <= 0) return;
        await InitializeAsync();
        await Task.Run(() =>
        {
            using var conn = OpenConnection();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = @"
                UPDATE history_items
                SET output_path = $output_path
                WHERE id = $id;
            ";
            cmd.Parameters.AddWithValue("$output_path", outputPath ?? string.Empty);
            cmd.Parameters.AddWithValue("$id", id);
            cmd.ExecuteNonQuery();
        });
    }

    public async Task<List<HistoryItem>> QueryItemsAsync(HistoryFilterOptions? filter = null)
    {
        await InitializeAsync();
        filter ??= new HistoryFilterOptions();

        return await Task.Run(() =>
        {
            using var conn = OpenConnection();
            using var cmd = conn.CreateCommand();

            var sql = new StringBuilder(@"
                SELECT
                    id,
                    title,
                    created_at,
                    mode,
                    style_name,
                    color_theme,
                    source_image_path,
                    output_path,
                    thumbnail_path,
                    parameters_json,
                    render_time_ms,
                    is_favorite
                FROM history_items
                WHERE 1 = 1
            ");

            var category = (filter.Category ?? "all").Trim().ToLowerInvariant();
            if (category == "favorites")
            {
                sql.Append(" AND is_favorite = 1");
            }
            else if (category == "static")
            {
                sql.Append(" AND mode = $mode_static");
                cmd.Parameters.AddWithValue("$mode_static", "Static & Vector");
            }
            else if (category == "3d")
            {
                sql.Append(" AND mode = $mode_3d");
                cmd.Parameters.AddWithValue("$mode_3d", "3D Animated Reveal");
            }
            else if (category == "pygame")
            {
                sql.Append(" AND mode = $mode_pygame");
                cmd.Parameters.AddWithValue("$mode_pygame", "Pygame Animation");
            }
            else if (category == "portrait")
            {
                sql.Append(" AND mode = $mode_portrait");
                cmd.Parameters.AddWithValue("$mode_portrait", "Portrait Retouch");
            }

            if (!string.IsNullOrWhiteSpace(filter.StyleFilter) &&
                !string.Equals(filter.StyleFilter, "all", StringComparison.OrdinalIgnoreCase))
            {
                sql.Append(" AND style_name = $style_name");
                cmd.Parameters.AddWithValue("$style_name", filter.StyleFilter.Trim());
            }

            if (!string.IsNullOrWhiteSpace(filter.SearchQuery))
            {
                sql.Append(@" AND (
                    title LIKE $q COLLATE NOCASE OR
                    style_name LIKE $q COLLATE NOCASE OR
                    color_theme LIKE $q COLLATE NOCASE OR
                    source_image_path LIKE $q COLLATE NOCASE
                )");
                cmd.Parameters.AddWithValue("$q", $"%{filter.SearchQuery.Trim()}%");
            }

            sql.Append(" ORDER BY is_favorite DESC, id DESC LIMIT 250;");
            cmd.CommandText = sql.ToString();

            var results = new List<HistoryItem>();
            using var reader = cmd.ExecuteReader();
            while (reader.Read())
            {
                results.Add(new HistoryItem
                {
                    Id = reader.GetInt64(0),
                    Title = reader.GetString(1),
                    CreatedAt = reader.GetString(2),
                    Mode = reader.GetString(3),
                    StyleName = reader.GetString(4),
                    ColorTheme = reader.GetString(5),
                    SourceImagePath = reader.GetString(6),
                    OutputPath = reader.IsDBNull(7) ? null : reader.GetString(7),
                    ThumbnailPath = reader.GetString(8),
                    ParametersJson = reader.GetString(9),
                    RenderTimeMs = reader.GetInt32(10),
                    IsFavorite = reader.GetInt32(11) != 0
                });
            }

            return results;
        });
    }

    public async Task ToggleFavoriteAsync(long id, bool isFavorite)
    {
        if (id <= 0) return;
        await InitializeAsync();
        await Task.Run(() =>
        {
            using var conn = OpenConnection();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = @"
                UPDATE history_items
                SET is_favorite = $is_favorite
                WHERE id = $id;
            ";
            cmd.Parameters.AddWithValue("$is_favorite", isFavorite ? 1 : 0);
            cmd.Parameters.AddWithValue("$id", id);
            cmd.ExecuteNonQuery();
        });
    }

    public async Task DeleteItemAsync(long id)
    {
        if (id <= 0) return;
        await InitializeAsync();
        await Task.Run(() =>
        {
            string? thumbPath = null;
            using (var conn = OpenConnection())
            {
                using (var readCmd = conn.CreateCommand())
                {
                    readCmd.CommandText = "SELECT thumbnail_path FROM history_items WHERE id = $id;";
                    readCmd.Parameters.AddWithValue("$id", id);
                    thumbPath = readCmd.ExecuteScalar() as string;
                }

                using (var delCmd = conn.CreateCommand())
                {
                    delCmd.CommandText = "DELETE FROM history_items WHERE id = $id;";
                    delCmd.Parameters.AddWithValue("$id", id);
                    delCmd.ExecuteNonQuery();
                }
            }

            TryDeleteThumbnail(thumbPath);
        });
    }

    public async Task<int> ClearNonFavoritesAsync()
    {
        await InitializeAsync();
        return await Task.Run(() =>
        {
            var thumbsToDelete = new List<string>();
            int deleted;

            using (var conn = OpenConnection())
            {
                using (var readCmd = conn.CreateCommand())
                {
                    readCmd.CommandText = "SELECT thumbnail_path FROM history_items WHERE is_favorite = 0;";
                    using var reader = readCmd.ExecuteReader();
                    while (reader.Read())
                    {
                        var path = reader.IsDBNull(0) ? string.Empty : reader.GetString(0);
                        if (!string.IsNullOrWhiteSpace(path))
                            thumbsToDelete.Add(path);
                    }
                }

                using (var delCmd = conn.CreateCommand())
                {
                    delCmd.CommandText = "DELETE FROM history_items WHERE is_favorite = 0;";
                    deleted = delCmd.ExecuteNonQuery();
                }
            }

            foreach (var thumb in thumbsToDelete)
            {
                TryDeleteThumbnail(thumb);
            }

            return deleted;
        });
    }

    private SqliteConnection OpenConnection()
    {
        var conn = new SqliteConnection(_connectionString);
        conn.Open();
        using var pragma = conn.CreateCommand();
        pragma.CommandText = "PRAGMA busy_timeout = 3000;";
        pragma.ExecuteNonQuery();
        return conn;
    }

    private static void WriteJpeg(BitmapSource source, string outputPath)
    {
        var encoder = new JpegBitmapEncoder { QualityLevel = 82 };
        encoder.Frames.Add(BitmapFrame.Create(source));
        using var fs = new FileStream(outputPath, FileMode.Create, FileAccess.Write, FileShare.Read);
        encoder.Save(fs);
    }

    private void TryDeleteThumbnail(string? thumbPath)
    {
        if (string.IsNullOrWhiteSpace(thumbPath)) return;
        try
        {
            var fullThumb = Path.GetFullPath(thumbPath);
            var fullDir = Path.GetFullPath(_thumbsDir);
            if (!fullThumb.StartsWith(fullDir, StringComparison.OrdinalIgnoreCase))
                return;
            if (File.Exists(fullThumb))
                File.Delete(fullThumb);
        }
        catch
        {
            // Ignore locked or missing thumbnail files safely
        }
    }
}
