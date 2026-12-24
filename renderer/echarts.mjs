// O pedaço do ECharts que os gráficos usam. O esbuild.mjs empacota em out/vendor/echarts.js, e o renderizador só o carrega quando o
// primeiro gráfico aparece: um notebook sem gráficos não paga por ele.
import { init, use } from 'echarts/core';
import { BarChart, LineChart, PieChart, SankeyChart, ScatterChart } from 'echarts/charts';
import { DataZoomComponent, GridComponent, LegendComponent, TitleComponent, TooltipComponent } from 'echarts/components';
import { LabelLayout } from 'echarts/features';
import { CanvasRenderer } from 'echarts/renderers';

use([BarChart, LineChart, PieChart, SankeyChart, ScatterChart, DataZoomComponent, GridComponent, LegendComponent, TitleComponent, TooltipComponent, LabelLayout, CanvasRenderer]);

export { init };
