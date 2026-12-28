(() => {
  "use strict";

  const root = document.documentElement;
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const desktop = matchMedia("(min-width: 860px)");
  const layers = new Map();
  const routes = new Map();
  let frame = 0;

  // Smoothed highlight segments in the original 1672 x 941 image coordinates.
  // Curved ridges omit pixel jitter; crystal segments keep their sharp corners.
  // Each visible segment owns its light: no travel through masked-out gaps.
  const upperRibbon = "M500.20 637.20 C509.84 640.55 541.02 651.90 558.03 657.27 C575.05 662.65 587.91 666.55 602.28 669.46 C616.65 672.38 632.36 673.64 644.26 674.76 C656.16 675.88 668.79 675.96 673.70 676.20 C677.70 676.40 681.70 676.30 685.70 676.20 C691.32 676.05 703.22 676.73 719.40 675.33 C735.57 673.93 763.36 671.18 782.73 667.78 C802.09 664.38 822.70 658.28 835.56 654.95 C848.42 651.62 848.59 651.50 859.88 647.79 C871.16 644.08 879.18 641.87 903.25 632.69 C927.32 623.51 980.16 601.79 1004.30 592.71 C1028.45 583.63 1035.52 582.07 1048.14 578.21 C1060.76 574.35 1069.65 571.88 1080.03 569.56 C1090.42 567.24 1101.36 565.59 1110.44 564.28 C1119.51 562.98 1125.67 562.37 1134.46 561.71 C1143.26 561.04 1155.41 560.49 1163.20 560.31 C1170.99 560.13 1171.14 560.06 1181.22 560.63 C1191.30 561.20 1208.85 562.17 1223.66 563.74 C1238.48 565.30 1256.35 567.81 1270.11 570.04 C1283.88 572.27 1294.32 574.49 1306.25 577.12 C1318.18 579.76 1330.07 582.66 1341.72 585.87 C1353.36 589.08 1365.76 592.95 1376.10 596.37 C1386.44 599.79 1391.14 601.11 1403.76 606.38 C1416.39 611.65 1436.92 620.52 1451.87 627.98 C1466.83 635.45 1478.39 641.32 1493.48 651.17 C1508.58 661.03 1527.69 675.84 1542.43 687.12 C1557.17 698.41 1575.32 713.60 1581.90 718.90";

  const contours = {
  "nexus": [
    "M248.80 55.50 C247.85 59.70 244.54 73.28 243.07 80.72 C241.60 88.16 240.78 92.52 239.97 100.12 C239.17 107.72 238.49 118.67 238.25 126.32 C238.01 133.96 238.14 138.75 238.52 145.98 C238.90 153.22 239.43 160.85 240.53 169.73 C241.63 178.62 243.55 191.02 245.13 199.29 C246.70 207.56 247.91 212.17 249.97 219.34 C252.04 226.51 253.91 233.18 257.51 242.33 C261.11 251.47 266.28 263.75 271.59 274.22 C276.91 284.68 282.30 294.12 289.41 305.12 C296.52 316.11 302.94 325.27 314.25 340.18 C325.57 355.08 345.43 377.79 357.32 394.55 C369.22 411.31 378.22 427.64 385.63 440.72 C393.04 453.79 396.35 461.20 401.80 473.00 C407.25 484.80 413.63 499.80 418.32 511.51 C423.01 523.22 423.50 526.80 429.96 543.24 C436.42 559.69 448.73 591.78 457.07 610.18 C465.42 628.59 476.03 645.96 480.04 653.69 C484.06 661.41 481.00 655.29 481.18 656.52 C481.36 657.76 481.11 660.34 481.10 661.10",
    "M477.50 672.20 C477.70 672.85 470.56 670.22 478.68 676.07 C486.80 681.92 511.15 698.35 526.20 707.30 C541.24 716.25 555.77 723.62 568.95 729.77 C582.13 735.93 592.12 740.05 605.28 744.25 C618.44 748.46 635.79 752.28 647.90 754.99 C660.00 757.69 666.63 758.86 677.92 760.49 C689.20 762.12 702.21 763.70 715.62 764.76 C729.02 765.82 746.24 766.62 758.35 766.87 C770.46 767.13 776.40 766.92 788.27 766.27 C800.14 765.62 815.72 764.53 829.58 762.97 C843.44 761.41 858.74 759.06 871.43 756.92 C884.12 754.77 892.68 753.15 905.70 750.12 C918.72 747.09 924.14 746.72 949.54 738.72 C974.95 730.73 1033.93 710.06 1058.11 702.17 C1082.29 694.29 1080.25 694.91 1094.64 691.42 C1109.03 687.93 1131.45 683.38 1144.44 681.24 C1157.44 679.09 1162.21 679.05 1172.59 678.55 C1182.97 678.04 1196.05 677.94 1206.72 678.19 C1217.40 678.44 1227.41 679.15 1236.63 680.04 C1245.85 680.92 1248.42 680.38 1262.04 683.51 C1275.67 686.64 1304.02 694.50 1318.36 698.83 C1332.70 703.16 1337.06 705.03 1348.07 709.47 C1359.08 713.90 1371.88 719.43 1384.43 725.44 C1396.99 731.45 1409.88 738.09 1423.42 745.54 C1436.95 752.98 1439.26 753.07 1465.65 770.11 C1492.05 787.14 1559.47 833.42 1581.78 847.73 C1604.08 862.04 1593.45 852.69 1599.47 855.97 C1605.49 859.25 1611.76 863.96 1617.89 867.40 C1624.03 870.83 1628.22 873.44 1636.29 876.58 C1644.36 879.72 1660.21 884.48 1666.30 886.23 C1672.38 887.99 1671.72 886.96 1672.80 887.10",
    "M1.60 573.20 C2.58 571.36 1.53 570.94 7.50 562.18 C13.46 553.43 27.34 533.11 37.37 520.67 C47.40 508.23 56.95 497.65 67.67 487.54 C78.40 477.43 90.75 467.87 101.71 460.01 C112.67 452.16 125.95 444.79 133.43 440.41 C140.90 436.02 140.21 436.55 146.58 433.70 C152.94 430.85 161.35 426.65 171.62 423.31 C181.90 419.98 198.14 415.71 208.25 413.69 C218.36 411.66 225.54 411.65 232.26 411.15 C238.98 410.65 243.06 410.51 248.56 410.69 C254.07 410.86 260.97 411.31 265.30 412.20 C269.62 413.08 272.97 415.37 274.50 416.00",
    upperRibbon,
    "M1004.80 1.00 C1005.40 0.97 999.56 -0.95 1008.37 0.83 C1017.18 2.61 1043.24 8.84 1057.66 11.69 C1072.08 14.54 1079.95 15.87 1094.91 17.93 C1109.86 19.98 1125.81 21.93 1147.39 24.03 C1168.97 26.13 1202.88 28.49 1224.39 30.53 C1245.90 32.57 1260.39 34.10 1276.46 36.25 C1292.53 38.40 1308.34 40.98 1320.81 43.41 C1333.28 45.84 1338.33 46.58 1351.28 50.82 C1364.22 55.05 1382.23 61.68 1398.48 68.82 C1414.73 75.96 1437.61 87.16 1448.80 93.65 C1459.98 100.14 1460.54 103.17 1465.60 107.78 C1470.66 112.39 1474.36 115.91 1479.14 121.30 C1483.92 126.70 1489.65 133.87 1494.29 140.15 C1498.93 146.43 1502.24 150.34 1506.98 158.99 C1511.72 167.64 1519.01 183.53 1522.71 192.05 C1526.41 200.57 1526.90 202.95 1529.17 210.11 C1531.44 217.27 1534.05 224.63 1536.31 235.02 C1538.57 245.41 1541.03 260.30 1542.74 272.46 C1544.45 284.62 1545.91 297.24 1546.57 307.98 C1547.24 318.72 1547.23 326.38 1546.76 336.90 C1546.29 347.43 1544.79 362.25 1543.75 371.11 C1542.70 379.97 1542.75 380.01 1540.48 390.07 C1538.20 400.14 1533.90 419.58 1530.10 431.51 C1526.31 443.44 1520.75 454.76 1517.70 461.64 C1514.65 468.52 1514.43 468.62 1511.80 472.78 C1509.17 476.94 1506.30 481.44 1501.93 486.61 C1497.57 491.77 1491.30 498.36 1485.59 503.77 C1479.89 509.18 1474.77 513.51 1467.71 519.04 C1460.64 524.57 1454.30 529.51 1443.18 536.94 C1432.06 544.38 1411.70 557.32 1401.00 563.67 C1390.29 570.01 1385.11 571.38 1378.96 575.00 C1372.80 578.62 1366.80 582.79 1364.06 585.41 C1361.33 588.04 1363.41 589.85 1362.55 590.75 C1361.69 591.65 1359.51 590.79 1358.90 590.80"
  ],
  "nexus-refraction": [
    "M18.00 580.00 L59.70 558.00 L60.40 554.50",
    "M56.10 537.50 L190.10 404.50 L213.40 385.30 L283.90 311.70 L288.80 312.40 L290.00 308.30 L292.00 311.30 L289.00 317.30 L289.00 731.00",
    "M302.00 325.00 L389.70 453.60 L400.60 475.20 L404.70 476.00 L433.10 518.20 L437.30 529.90 L459.00 558.60 L461.70 563.50 L461.80 581.50",
    "M450.10 581.00 L436.10 600.50 L431.90 601.30 L426.20 611.90 L427.00 616.00 L407.30 646.00 L401.40 645.80 L400.30 651.30 L399.10 647.90 L395.10 649.20 L305.10 601.50 L301.10 602.80",
    "M17.60 579.10 L193.90 490.90 L201.00 491.80 L201.10 488.80 L201.00 527.30 L198.00 530.20 L198.00 607.90 L213.00 619.90 L213.00 637.80",
    "M197.20 642.70 L69.90 596.10 L63.70 603.40 L64.00 642.30 L65.00 663.30 L71.50 675.50 L71.80 711.40 L62.00 728.90",
    "M1668.00 569.40 L1653.90 564.20",
    "M1600.80 543.00 L1480.00 497.40 L1471.70 493.90 L1470.20 488.30",
    "M1448.00 496.50 L1447.20 613.40",
    "M1462.20 622.50 L1462.50 718.30",
    "M1447.50 727.20 L1448.10 790.20 L1462.00 802.10 L1447.90 793.30 L1448.10 737.40",
    "M1402.60 685.60 L1383.10 670.90 L1319.00 638.50 L1320.00 449.70 L1322.90 444.10 L1351.90 418.10 L1355.10 407.70 L1365.30 406.00 L1442.00 343.70 L1446.90 344.90 L1449.30 486.40 L1447.60 615.20",
    "M1462.60 624.20 L1462.80 714.10",
    "M1447.80 723.10 L1446.00 795.00",
    "M1086.40 34.40 L1167.00 70.10 L1177.70 71.60 L1183.00 80.10 L1204.40 82.00 L1209.20 86.80 L1241.20 95.80 L1291.00 0.00"
  ],
  "nexus-field": [
    "M184.70 137.00 C185.07 138.04 181.85 135.93 186.95 143.22 C192.05 150.51 207.80 170.03 215.31 180.75 C222.81 191.47 226.69 197.70 231.97 207.54 C237.25 217.39 243.25 231.05 246.99 239.82 C250.74 248.59 252.78 253.95 254.44 260.15 C256.11 266.34 256.73 268.20 256.98 276.99 C257.23 285.78 256.56 304.31 255.93 312.88 C255.29 321.45 254.40 323.09 253.19 328.41 C251.98 333.72 250.02 340.57 248.64 344.78 C247.26 348.98 245.51 351.58 244.90 353.64 C244.30 355.69 244.98 356.52 245.00 357.10",
    "M258.30 363.30 C258.20 364.78 258.71 365.86 257.70 372.20 C256.69 378.55 253.32 394.39 252.23 401.37 C251.15 408.35 251.37 411.98 251.20 414.10",
    "M297.30 405.00 C301.09 409.64 314.38 426.45 320.05 432.84 C325.72 439.22 329.42 441.56 331.30 443.30",
    "M335.60 447.90 C337.49 449.81 342.68 455.41 346.97 459.33 C351.25 463.26 353.30 465.89 361.30 471.44 C369.31 476.99 383.27 485.64 395.02 492.63 C406.77 499.62 425.11 509.87 431.79 513.35 C438.48 516.84 433.61 513.93 435.13 513.55 C436.65 513.18 439.94 511.51 440.90 511.10",
    "M451.10 505.50 C452.09 506.90 450.88 506.50 457.04 513.90 C463.21 521.30 480.42 540.14 488.10 549.91 C495.77 559.68 494.15 561.58 503.10 572.53 C512.04 583.48 525.48 600.02 541.77 615.61 C558.05 631.20 585.32 654.07 600.79 666.05 C616.26 678.03 626.71 682.64 634.60 687.49 C642.48 692.34 644.92 693.57 648.08 695.14 C651.24 696.71 651.74 695.95 653.56 696.93 C655.38 697.91 658.09 700.32 659.00 701.00",
    "M6.20 629.10 C7.12 628.70 8.91 627.53 11.75 626.68 C14.58 625.82 19.82 624.73 23.21 623.98 C26.61 623.22 30.08 622.35 32.12 622.12 C34.17 621.89 34.94 622.52 35.50 622.60",
    "M42.10 631.80 C49.30 629.54 73.88 621.10 85.31 618.26 C96.74 615.43 103.99 615.40 110.70 614.79 C117.41 614.18 120.40 614.39 125.54 614.60 C130.68 614.81 132.69 614.54 141.54 616.05 C150.40 617.56 169.30 621.17 178.65 623.65 C188.00 626.13 186.08 625.76 197.65 630.94 C209.22 636.12 236.74 648.78 248.08 654.72 C259.42 660.65 254.84 659.99 265.68 666.55 C276.53 673.11 301.20 687.23 313.15 694.09 C325.11 700.95 329.49 703.55 337.39 707.72 C345.28 711.88 350.62 714.95 360.51 719.07 C370.39 723.18 386.06 729.16 396.70 732.39 C407.34 735.62 411.83 737.12 424.36 738.44 C436.89 739.77 455.95 739.17 471.86 740.33 C487.77 741.49 499.92 743.88 519.83 745.39 C539.75 746.90 569.09 749.94 591.35 749.39 C613.61 748.83 633.34 745.01 653.38 742.06 C673.42 739.11 701.90 733.43 711.60 731.70",
    "M717.80 717.20 C725.40 717.12 744.96 719.53 763.38 716.70 C781.81 713.86 811.89 704.87 828.36 700.19 C844.82 695.51 848.05 692.71 862.19 688.61 C876.33 684.51 904.70 677.77 913.20 675.60",
    "M958.20 700.80 C961.45 699.73 965.89 699.00 977.68 694.39 C989.48 689.78 1010.81 680.18 1028.98 673.15 C1047.16 666.13 1074.22 656.58 1086.72 652.23 C1099.22 647.87 1101.12 647.87 1104.00 647.00",
    "M1163.00 636.10 C1163.59 636.13 1164.17 636.78 1166.55 636.25 C1168.92 635.73 1174.88 633.49 1177.26 632.97 C1179.63 632.44 1180.21 633.08 1180.80 633.10",
    "M1186.30 629.80 C1187.45 629.88 1185.65 631.18 1193.18 630.27 C1200.71 629.35 1225.11 625.29 1231.50 624.30",
    "M1255.20 619.30 C1259.85 617.97 1270.40 615.32 1283.13 611.32 C1295.85 607.32 1312.70 602.24 1331.53 595.29 C1350.36 588.35 1378.70 577.50 1396.10 569.65 C1413.50 561.81 1424.57 554.63 1435.93 548.22 C1447.29 541.81 1456.09 536.44 1464.24 531.21 C1472.39 525.98 1480.19 520.52 1484.85 516.82 C1489.51 513.12 1490.97 510.30 1492.20 509.00",
    "M1541.20 435.20 C1541.43 434.61 1542.71 435.60 1542.61 431.67 C1542.51 427.73 1541.40 417.29 1540.59 411.59 C1539.79 405.89 1538.97 402.00 1537.76 397.45 C1536.56 392.91 1534.15 387.05 1533.37 384.32 C1532.60 381.59 1532.72 382.12 1533.11 381.09 C1533.50 380.05 1535.27 378.60 1535.70 378.10",
    "M1546.10 374.60 C1546.48 371.46 1547.52 361.10 1548.37 355.77 C1549.23 350.44 1550.19 356.24 1551.21 342.61 C1552.23 328.98 1553.95 285.43 1554.50 274.00",
    "M1529.70 256.10 C1529.58 255.55 1530.16 255.37 1528.96 252.80 C1527.77 250.22 1523.52 243.24 1522.55 240.65 C1521.58 238.06 1523.33 238.32 1523.14 237.26 C1522.95 236.20 1521.69 234.79 1521.40 234.30",
    "M1394.10 99.10 C1392.37 98.12 1385.43 94.18 1383.70 93.20",
    "M1297.90 60.30 C1288.01 61.86 1249.97 68.15 1238.55 69.69 C1227.14 71.22 1232.94 70.04 1229.40 69.50 C1225.87 68.96 1220.22 66.97 1217.35 66.44 C1214.49 65.92 1216.38 65.18 1212.21 66.36 C1208.03 67.54 1197.94 71.83 1192.28 73.54 C1186.63 75.24 1186.85 75.23 1178.27 76.58 C1169.69 77.92 1152.01 80.66 1140.80 81.61 C1129.59 82.56 1115.97 82.19 1111.00 82.30",
    "M563.00 754.70 C565.09 754.23 560.29 753.95 575.54 751.89 C590.80 749.83 632.56 745.57 654.51 742.32 C676.47 739.08 691.96 735.51 707.27 732.43 C722.59 729.34 739.88 725.24 746.40 723.80",
    "M798.00 762.90 C799.19 763.26 801.63 765.72 805.12 765.07 C808.60 764.42 816.60 760.01 818.90 759.00",
    "M894.80 725.60 C896.36 725.19 895.21 726.49 904.16 723.14 C913.11 719.79 941.11 708.44 948.50 705.50",
    "M954.10 703.00 C958.07 701.64 965.31 699.85 977.92 694.83 C990.53 689.82 1012.24 679.79 1029.78 672.90 C1047.31 666.02 1071.24 657.57 1083.11 653.52 C1094.98 649.47 1098.02 649.42 1101.00 648.60",
    "M1163.40 636.60 C1166.85 635.75 1174.26 633.26 1184.09 631.48 C1193.91 629.70 1212.86 627.38 1222.33 625.91 C1231.80 624.44 1237.27 623.45 1240.92 622.66 C1244.56 621.88 1243.65 621.44 1244.20 621.20",
    "M1252.90 618.90 C1254.93 618.52 1260.02 617.91 1265.06 616.64 C1270.10 615.37 1270.14 615.54 1283.12 611.29 C1296.11 607.04 1330.10 595.28 1342.95 591.17 C1355.80 587.05 1357.32 587.36 1360.20 586.60",
    "M1387.60 587.80 C1389.57 587.60 1397.43 586.80 1399.40 586.60"
  ]
};

  function edgeMask(paths, viewBox) {
    const strokes = paths.map(edge => `<path d="${edge}"/>`).join("");
    const mask = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}"><defs><filter id="soft" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation=".65"/></filter></defs><g fill="none" stroke="white" stroke-linecap="round" stroke-linejoin="round" filter="url(#soft)"><g stroke-width="10" opacity=".12">${strokes}</g><g stroke-width="4" opacity=".4">${strokes}</g><g stroke-width="2.2">${strokes}</g></g></svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(mask)}")`;
  }

  function appendRibbonGlint(scene, glint, route, points) {
    // A shared mask lets a passing glint light up the next ribbon at a crossing.
    // Clip each light to its own edge. Bound the mask to the sampled route,
    // allowing for half a sampling step and the soft outer stroke.
    const padding = 14;
    const xs = points.map(point => point.x);
    const ys = points.map(point => point.y);
    const left = Math.floor(Math.min(...xs)) - padding;
    const top = Math.floor(Math.min(...ys)) - padding;
    const width = Math.ceil(Math.max(...xs)) + padding - left;
    const height = Math.ceil(Math.max(...ys)) + padding - top;
    const track = document.createElement("span");
    track.className = "nexus-ribbon-track";
    Object.assign(track.style, {
      left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px`,
      maskImage: edgeMask([route], `${left} ${top} ${width} ${height}`),
    });
    glint.style.left = `${-left}px`;
    glint.style.top = `${-top}px`;
    track.append(glint);
    scene.append(track);
  }

  function motionRoute(route) {
    const cached = routes.get(route);
    if (cached) return cached;
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", route);
    const length = path.getTotalLength();
    const steps = Math.ceil(length / 12);
    const points = Array.from({ length: steps + 1 }, (_, step) => path.getPointAtLength(step / steps * length));
    const keyframes = points.map((point, step) => {
      const progress = step / steps;
      return {
        transform: `translate3d(${point.x - 120}px, ${point.y - 120}px, 0)`,
        opacity: Math.min(1, progress / .08, (1 - progress) / .12),
      };
    });
    const duration = Math.max(6000, Math.min(18000, length / 65 * 1000));
    const plan = { points, keyframes, duration };
    routes.set(route, plan);
    return plan;
  }

  function createScene(scene) {
    const node = document.createElement("span");
    node.className = "nexus-contour-scene";
    const paths = contours[scene];
    if (scene === "nexus-refraction") {
      node.style.maskImage = edgeMask(paths, "0 0 1672 941");
    } else if (scene === "nexus-field") {
      node.style.maskImage = "var(--nexus-panel-image)";
      node.style.maskMode = "luminance";
    }
    const animations = [];
    let lightIndex = 0;
    for (const route of paths) {
      const glint = document.createElement("span");
      glint.className = "nexus-edge-glint";
      const { points, keyframes, duration } = motionRoute(route);
      if (scene === "nexus") appendRibbonGlint(node, glint, route, points);
      else node.append(glint);
      const phase = performance.now() + lightIndex * 4100;
      const animate = (light, offset) => animations.push(light.animate(keyframes, {
        duration, iterations: Infinity,
        delay: -((phase + offset) % duration),
      }));
      animate(glint, 0);
      lightIndex++;
      if (route === upperRibbon) {
        // The two lights share one uninterrupted edge and fade only at its ends.
        const second = glint.cloneNode(false);
        glint.after(second);
        animate(second, duration / 2);
        lightIndex++;
      }
    }
    return { node, animations };
  }

  function retireAnimations(animations) {
    for (const animation of animations) animation.cancel();
  }

  // The route is sampled once per scene; transform/opacity animation runs on
  // the compositor. No per-frame JS, canvas or history observer is needed.
  function update() {
    frame = 0;
    const enabled = ["nexus", "nexus-sky"].includes(root.dataset.theme) && !document.hidden
      && window.AgentHubBackgroundMotionPreference.enabled(root, reducedMotion);
    const backgroundLoading = root.dataset.backgroundLoading === "true";
    const panelScene = desktop.matches && root.dataset.view === "chat"
      && root.dataset.surface === "desktop";
    const background = root.dataset.background?.replace(/^nexus-sky/u, "nexus");
    const scene = Object.hasOwn(contours, background) ? background : "nexus";
    const scale = Math.max(innerWidth / 1672, innerHeight / 941);
    let targets = enabled
      ? [...document.querySelectorAll(panelScene
        ? ".app-header, .task-rail, .chat, .activity-rail"
        : ".app-header"), ...(panelScene ? [] : [document.body])]
      : [];
    // Keep the visible contours aligned with the current image during decode.
    // Wait for the image commit before creating any new scenes.
    if (backgroundLoading) targets = targets.filter(target => layers.has(target));
    for (const [target, { layer, animations }] of layers) {
      if (!targets.includes(target)) {
        retireAnimations(animations);
        layer.remove();
        layers.delete(target);
      }
    }
    // Read every box before writing styles, including border inset: the traces
    // must use the same viewport projection as background-attachment: fixed.
    const boxes = targets.map(target => {
      const box = target.getBoundingClientRect();
      return [target, target === document.body ? 0 : box.left + target.clientLeft,
        target === document.body ? 0 : box.top + target.clientTop];
    });
    for (const [target, left, top] of boxes) {
      let record = layers.get(target);
      if (!record) {
        const layer = document.createElement("span");
        layer.className = "nexus-contour-light";
        layer.setAttribute("aria-hidden", "true");
        target.prepend(layer);
        record = { layer, animations: [] };
        layers.set(target, record);
      }
      const { layer } = record;
      if (!backgroundLoading && layer.dataset.scene !== scene) {
        retireAnimations(record.animations);
        const { node, animations } = createScene(scene);
        layer.replaceChildren(node);
        record.animations = animations;
        layer.dataset.scene = scene;
      }
      layer.style.setProperty("--nexus-left", `${left}px`);
      layer.style.setProperty("--nexus-top", `${top}px`);
      layer.style.setProperty("--nexus-scene-x", `${(innerWidth - 1672 * scale) / 2 - left}px`);
      layer.style.setProperty("--nexus-scene-y", `${(innerHeight - 941 * scale) / 2 - top}px`);
      layer.style.setProperty("--nexus-scene-scale", scale);
    }
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(update);
  }
  const resize = new ResizeObserver(schedule);
  for (const target of [root, ...document.querySelectorAll(".app-header, .task-rail, .chat, .activity-rail")]) {
    resize.observe(target);
  }
  new MutationObserver(schedule).observe(root, {
    attributes: true,
    attributeFilter: ["data-theme", "data-background", "data-background-loading", "data-background-motion", "data-view", "data-surface", "data-activity-rail-visibility"],
  });
  reducedMotion.addEventListener("change", schedule);
  desktop.addEventListener("change", schedule);
  document.addEventListener("visibilitychange", () => {
    // Hidden documents may suspend requestAnimationFrame before its callback.
    if (document.hidden) {
      cancelAnimationFrame(frame);
      update();
    } else schedule();
  });
  window.addEventListener("resize", schedule);
  update();
})();
