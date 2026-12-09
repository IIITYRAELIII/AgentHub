using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;

internal static class AgentHubIconBuilder
{
    private static readonly int[] IconSizes = { 16, 20, 24, 32, 48, 64, 128, 256 };

    private static Rectangle VisibleBounds(Bitmap source)
    {
        int left = source.Width, top = source.Height, right = 0, bottom = 0;
        for (int y = 0; y < source.Height; y++)
        {
            for (int x = 0; x < source.Width; x++)
            {
                if (source.GetPixel(x, y).A == 0) continue;
                left = Math.Min(left, x);
                top = Math.Min(top, y);
                right = Math.Max(right, x + 1);
                bottom = Math.Max(bottom, y + 1);
            }
        }
        if (right <= left || bottom <= top) throw new InvalidDataException("Agent Hub icon is transparent");
        return Rectangle.FromLTRB(left, top, right, bottom);
    }

    private static byte[] RenderPng(Image source, int size, Rectangle sourceBounds, int padding)
    {
        using (Bitmap bitmap = new Bitmap(size, size, PixelFormat.Format32bppArgb))
        using (Graphics graphics = Graphics.FromImage(bitmap))
        using (ImageAttributes attributes = new ImageAttributes())
        using (MemoryStream stream = new MemoryStream())
        {
            graphics.CompositingMode = CompositingMode.SourceCopy;
            graphics.CompositingQuality = CompositingQuality.HighQuality;
            graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
            graphics.PixelOffsetMode = PixelOffsetMode.HighQuality;
            graphics.SmoothingMode = SmoothingMode.HighQuality;
            graphics.Clear(Color.Transparent);
            attributes.SetWrapMode(WrapMode.TileFlipXY);
            double scale = (size - 2.0 * padding) / Math.Max(sourceBounds.Width, sourceBounds.Height);
            int width = (int)Math.Round(sourceBounds.Width * scale);
            int height = (int)Math.Round(sourceBounds.Height * scale);
            graphics.DrawImage(
                source,
                new Rectangle((size - width) / 2, (size - height) / 2, width, height),
                sourceBounds.X,
                sourceBounds.Y,
                sourceBounds.Width,
                sourceBounds.Height,
                GraphicsUnit.Pixel,
                attributes
            );
            bitmap.Save(stream, ImageFormat.Png);
            return stream.ToArray();
        }
    }

    private static void WriteIcon(string sourceFile, string outputFile)
    {
        using (Bitmap source = new Bitmap(sourceFile))
        {
            if (source.Width != 256 || source.Height != 256)
            {
                throw new InvalidDataException(
                    String.Format("Agent Hub RuntimeHost icon must be 256x256, received {0}x{1}", source.Width, source.Height)
                );
            }

            Rectangle visible = VisibleBounds(source);
            Rectangle canvas = new Rectangle(0, 0, source.Width, source.Height);
            byte[][] layers = new byte[IconSizes.Length][];
            for (int index = 0; index < IconSizes.Length; index++)
            {
                int size = IconSizes[index];
                layers[index] = size <= 32 ? RenderPng(source, size, visible, 1) : RenderPng(source, size, canvas, 0);
            }

            using (FileStream stream = new FileStream(outputFile, FileMode.Create, FileAccess.Write, FileShare.None))
            using (BinaryWriter writer = new BinaryWriter(stream))
            {
                writer.Write((ushort)0);
                writer.Write((ushort)1);
                writer.Write((ushort)layers.Length);

                int offset = 6 + (16 * layers.Length);
                for (int index = 0; index < layers.Length; index++)
                {
                    int size = IconSizes[index];
                    writer.Write((byte)(size == 256 ? 0 : size));
                    writer.Write((byte)(size == 256 ? 0 : size));
                    writer.Write((byte)0);
                    writer.Write((byte)0);
                    writer.Write((ushort)1);
                    writer.Write((ushort)32);
                    writer.Write((uint)layers[index].Length);
                    writer.Write((uint)offset);
                    offset += layers[index].Length;
                }

                for (int index = 0; index < layers.Length; index++)
                {
                    writer.Write(layers[index]);
                }
            }
        }
    }

    private static int Main(string[] arguments)
    {
        if (arguments.Length != 2)
        {
            Console.Error.WriteLine("Usage: AgentHub.IconBuilder.exe <source.png> <output.ico>");
            return 2;
        }

        try
        {
            WriteIcon(arguments[0], arguments[1]);
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.ToString());
            return 1;
        }
    }
}
