import React, {useMemo} from 'react';
import {ScrollView, StyleSheet, Text, View} from 'react-native';
import {SvgXml} from 'react-native-svg';

import {renderMathSvg} from '../utils/markdownMath';
import {Colors} from './theme';

interface Props {
  tex: string;
  display: boolean;
  compact?: boolean;
  equationNumber?: string;
}

/** 原生端公式视图：MathJax SVG 按正文 16px 的坐标系换算为 RN 尺寸。 */
export function MathFormula({
  tex,
  display,
  compact = false,
  equationNumber,
}: Props) {
  const rendered = useMemo(() => {
    const svg = renderMathSvg(tex, display);
    if (!svg) {
      return null;
    }
    const viewBox = svg
      .match(/viewBox="([^"]+)"/)?.[1]
      ?.trim()
      .split(/\s+/);
    if (!viewBox || viewBox.length !== 4) {
      return null;
    }
    const widthUnits = Number(viewBox[2]);
    const heightUnits = Number(viewBox[3]);
    if (!(widthUnits > 0) || !(heightUnits > 0)) {
      return null;
    }
    // MathJax 的 1000 SVG units 对应 1em；compact 与正文同步缩小。
    const scale = (compact ? 13 : 16) / 1000;
    return {
      svg,
      width: widthUnits * scale,
      height: heightUnits * scale,
    };
  }, [compact, display, tex]);

  if (!rendered) {
    return (
      <Text style={[styles.fallback, compact ? styles.compactFallback : null]}>
        {display ? `$$${tex}$$` : `$${tex}$`}
      </Text>
    );
  }

  const formula = (
    <SvgXml
      xml={rendered.svg}
      width={rendered.width}
      height={rendered.height}
      color={compact ? Colors.textSecondary : Colors.text}
      accessible
      accessibilityLabel={tex}
    />
  );

  if (!display) {
    return formula;
  }

  return (
    <View style={styles.block}>
      <ScrollView
        horizontal
        style={styles.blockScroll}
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.blockContent}
      >
        {formula}
      </ScrollView>
      {equationNumber ? (
        <Text style={styles.eqno}>({equationNumber})</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  block: {marginVertical: 8, alignItems: 'center'},
  blockScroll: {alignSelf: 'stretch'},
  blockContent: {flexGrow: 1, justifyContent: 'center'},
  eqno: {alignSelf: 'flex-end', color: Colors.textSecondary, fontSize: 13},
  fallback: {color: Colors.text, fontSize: 16, lineHeight: 23},
  compactFallback: {
    color: Colors.textSecondary,
    fontSize: 13,
    lineHeight: 19,
  },
});
