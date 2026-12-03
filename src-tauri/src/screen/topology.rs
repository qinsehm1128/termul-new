//! Multi-display edge adjacency.
//!
//! The desktop stream is per-display: the client sends normalized pointer
//! coordinates against the display it is viewing. When the pointer reaches a
//! screen edge the session must continue on the *physically* adjacent monitor,
//! not on the next entry of the enumeration list. Adjacency therefore comes
//! from the global logical desktop layout (`origin` plus `pixel / scale`),
//! which is exactly the space [`super::screen`] injects pointer events in.

use serde::{Deserialize, Serialize};

use super::DisplayInfo;

/// One logical point of slack when deciding that two edges share a seam, so
/// fractional Retina sizes and platform rounding still line up.
const SEAM_TOLERANCE: f64 = 1.0;

/// Two displays only count as neighbours when their edges share at least one
/// logical point; corner contacts alone are not a seam.
const MIN_OVERLAP: f64 = 1.0;

/// A display edge in top-left origin global logical coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Edge {
    Left,
    Right,
    Top,
    Bottom,
}

impl Edge {
    /// The edge of the neighbouring display the pointer arrives through.
    pub fn opposite(self) -> Self {
        match self {
            Self::Left => Self::Right,
            Self::Right => Self::Left,
            Self::Top => Self::Bottom,
            Self::Bottom => Self::Top,
        }
    }

    fn is_horizontal(self) -> bool {
        matches!(self, Self::Left | Self::Right)
    }
}

/// A display resolved into the global logical desktop space.
#[derive(Debug, Clone)]
struct ScreenRect {
    display: DisplayInfo,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl ScreenRect {
    fn new(display: DisplayInfo) -> Option<Self> {
        let scale = display.scale;
        if !scale.is_finite()
            || scale <= 0.0
            || display.pixel_width == 0
            || display.pixel_height == 0
        {
            return None;
        }
        let width = f64::from(display.pixel_width) / scale;
        let height = f64::from(display.pixel_height) / scale;
        if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
            return None;
        }
        Some(Self {
            x: f64::from(display.origin_x),
            y: f64::from(display.origin_y),
            display,
            width,
            height,
        })
    }

    fn x1(&self) -> f64 {
        self.x + self.width
    }

    fn y1(&self) -> f64 {
        self.y + self.height
    }

    /// Global logical span covered on the axis parallel to `edge`.
    fn span(&self, edge: Edge) -> (f64, f64) {
        if edge.is_horizontal() {
            (self.y, self.y1())
        } else {
            (self.x, self.x1())
        }
    }

    /// True when the constant axis of `edge` lines up with `other`'s seam.
    fn shares_seam(&self, edge: Edge, other: &Self) -> bool {
        match edge {
            Edge::Right => (other.x - self.x1()).abs() <= SEAM_TOLERANCE,
            Edge::Left => (other.x1() - self.x).abs() <= SEAM_TOLERANCE,
            Edge::Bottom => (other.y - self.y1()).abs() <= SEAM_TOLERANCE,
            Edge::Top => (other.y1() - self.y).abs() <= SEAM_TOLERANCE,
        }
    }

    /// Mirrored displays share a rectangle; they are the same picture, never a
    /// place the pointer can travel to.
    fn mirrors(&self, other: &Self) -> bool {
        (self.x - other.x).abs() <= SEAM_TOLERANCE
            && (self.y - other.y).abs() <= SEAM_TOLERANCE
            && (self.width - other.width).abs() <= SEAM_TOLERANCE
            && (self.height - other.height).abs() <= SEAM_TOLERANCE
    }
}

/// Where a pointer lands after leaving one display through an edge.
#[derive(Debug, Clone, PartialEq)]
pub struct Crossing {
    /// Display the pointer continues on.
    pub display: DisplayInfo,
    /// Edge of [`Crossing::display`] the pointer enters through.
    pub edge: Edge,
    /// Normalized coordinate along [`Crossing::edge`], `0.0..=1.0`.
    pub along: f64,
}

/// One seam advertised to clients: which display continues past an edge and
/// over which part of that edge.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeLink {
    /// Identity of the adjacent display.
    pub display: String,
    /// Edge of `display` the pointer enters through.
    pub enter: Edge,
    /// Normalized start of the shared seam on the neighbour's entry edge.
    pub overlap_start: f64,
    /// Normalized end of the shared seam on the neighbour's entry edge.
    pub overlap_end: f64,
}

/// Every seam of one display, as sent in the desktop `info` payload.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DisplayLinks {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub left: Option<EdgeLink>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub right: Option<EdgeLink>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top: Option<EdgeLink>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bottom: Option<EdgeLink>,
}

impl DisplayLinks {
    fn slot(&mut self, edge: Edge) -> &mut Option<EdgeLink> {
        match edge {
            Edge::Left => &mut self.left,
            Edge::Right => &mut self.right,
            Edge::Top => &mut self.top,
            Edge::Bottom => &mut self.bottom,
        }
    }
}

/// Immutable adjacency model of the current desktop layout.
#[derive(Debug, Clone, Default)]
pub struct Topology {
    rects: Vec<ScreenRect>,
}

impl Topology {
    /// Build from an enumerated display list. Displays with unusable geometry
    /// are dropped rather than poisoning every lookup.
    pub fn new(displays: impl IntoIterator<Item = DisplayInfo>) -> Self {
        Self {
            rects: displays.into_iter().filter_map(ScreenRect::new).collect(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.rects.is_empty()
    }

    fn find(&self, id: &str) -> Option<&ScreenRect> {
        self.rects.iter().find(|rect| rect.display.id == id)
    }

    fn neighbor(&self, from: &ScreenRect, edge: Edge, point: f64) -> Option<&ScreenRect> {
        let mut best: Option<(&ScreenRect, f64)> = None;
        for other in &self.rects {
            if other.display.id == from.display.id
                || other.mirrors(from)
                || !from.shares_seam(edge, other)
            {
                continue;
            }
            let (start, end) = from.span(edge);
            let (other_start, other_end) = other.span(edge);
            // The pointer keeps its position on the seam, so the neighbour has
            // to actually cover that point.
            if point < other_start - SEAM_TOLERANCE || point > other_end + SEAM_TOLERANCE {
                continue;
            }
            let overlap = end.min(other_end) - start.max(other_start);
            if overlap < MIN_OVERLAP {
                continue;
            }
            let better = best.is_none_or(|(_, best_overlap)| overlap > best_overlap);
            if better {
                best = Some((other, overlap));
            }
        }
        // `best` holds the widest shared seam; ties keep the first in
        // enumeration order, which keeps the mapping deterministic.
        best.map(|(other, _)| other)
    }

    /// Resolve a pointer that leaves `from_id` through `edge` at normalized
    /// `along` (`0.0` = left/top of that edge, `1.0` = right/bottom).
    pub fn cross(&self, from_id: &str, edge: Edge, along: f64) -> Option<Crossing> {
        if !along.is_finite() {
            return None;
        }
        let from = self.find(from_id)?;
        let along = along.clamp(0.0, 1.0);
        let (start, end) = from.span(edge);
        let point = start + along * (end - start);
        let other = self.neighbor(from, edge, point)?;
        let (other_start, other_end) = other.span(edge);
        let span = other_end - other_start;
        if span <= 0.0 {
            return None;
        }
        let along = ((point - other_start) / span).clamp(0.0, 1.0);
        Some(Crossing {
            display: other.display.clone(),
            edge: edge.opposite(),
            along,
        })
    }

    /// Resolve a crossing from pointer motion: `u`/`v` are the normalized
    /// position on `from_id`, `du`/`dv` the motion that carried it there. Only
    /// a pointer that reached the edge *and* keeps moving outward crosses.
    pub fn cross_from_motion(
        &self,
        from_id: &str,
        u: f64,
        v: f64,
        du: f64,
        dv: f64,
    ) -> Option<Crossing> {
        if !u.is_finite() || !v.is_finite() || !du.is_finite() || !dv.is_finite() {
            return None;
        }
        let horizontal = (du > 0.0 && u >= 1.0) || (du < 0.0 && u <= 0.0);
        let vertical = (dv > 0.0 && v >= 1.0) || (dv < 0.0 && v <= 0.0);
        let (edge, along) = match (horizontal, vertical) {
            (true, false) => (if du > 0.0 { Edge::Right } else { Edge::Left }, v),
            (false, true) => (if dv > 0.0 { Edge::Bottom } else { Edge::Top }, u),
            (true, true) => {
                // Both axes are pinned at an edge: follow the dominant motion
                // so a corner drag does not oscillate between two neighbours.
                if du.abs() >= dv.abs() {
                    (if du > 0.0 { Edge::Right } else { Edge::Left }, v)
                } else {
                    (if dv > 0.0 { Edge::Bottom } else { Edge::Top }, u)
                }
            }
            (false, false) => return None,
        };
        self.cross(from_id, edge, along)
    }

    /// Seams for every display, in enumeration order, for the desktop `info`
    /// payload. Display identities are reused as-is; nothing is inferred.
    pub fn links(&self) -> Vec<DisplayLinks> {
        self.rects
            .iter()
            .map(|rect| {
                let mut links = DisplayLinks {
                    id: rect.display.id.clone(),
                    left: None,
                    right: None,
                    top: None,
                    bottom: None,
                };
                for edge in [Edge::Left, Edge::Right, Edge::Top, Edge::Bottom] {
                    let (start, end) = rect.span(edge);
                    // Mid-seam probe: any neighbour covering the widest part of
                    // the seam is found, and the advertised overlap is the
                    // neighbour's own normalized extent.
                    let point = (start + end) / 2.0;
                    let Some(other) = self.neighbor(rect, edge, point) else {
                        continue;
                    };
                    let (other_start, other_end) = other.span(edge);
                    let span = other_end - other_start;
                    if span <= 0.0 {
                        continue;
                    }
                    let seam_start = start.max(other_start);
                    let seam_end = end.min(other_end);
                    *links.slot(edge) = Some(EdgeLink {
                        display: other.display.id.clone(),
                        enter: edge.opposite(),
                        overlap_start: ((seam_start - other_start) / span).clamp(0.0, 1.0),
                        overlap_end: ((seam_end - other_start) / span).clamp(0.0, 1.0),
                    });
                }
                links
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn display(id: &str, pixel: (u32, u32), scale: f64, origin: (i32, i32)) -> DisplayInfo {
        DisplayInfo {
            id: id.into(),
            name: id.into(),
            pixel_width: pixel.0,
            pixel_height: pixel.1,
            scale,
            origin_x: origin.0,
            origin_y: origin.1,
            is_primary: origin == (0, 0),
        }
    }

    fn side_by_side() -> Topology {
        Topology::new([
            display("main", (1920, 1080), 1.0, (0, 0)),
            display("right", (1920, 1080), 1.0, (1920, 0)),
        ])
    }

    #[test]
    fn horizontal_neighbours_cross_in_both_directions() {
        let topology = side_by_side();
        let crossed = topology
            .cross("main", Edge::Right, 0.5)
            .expect("right seam");
        assert_eq!(crossed.display.id, "right");
        assert_eq!(crossed.edge, Edge::Left);
        assert!((crossed.along - 0.5).abs() < 1e-9);

        let back = topology
            .cross("right", Edge::Left, 0.25)
            .expect("left seam");
        assert_eq!(back.display.id, "main");
        assert_eq!(back.edge, Edge::Right);
        assert!((back.along - 0.25).abs() < 1e-9);
    }

    #[test]
    fn seams_that_do_not_exist_do_not_cross() {
        let topology = side_by_side();
        assert!(topology.cross("main", Edge::Left, 0.5).is_none());
        assert!(topology.cross("right", Edge::Right, 0.5).is_none());
        assert!(topology.cross("main", Edge::Top, 0.5).is_none());
        assert!(topology.cross("missing", Edge::Right, 0.5).is_none());
    }

    #[test]
    fn retina_pixels_are_converted_to_logical_points() {
        // 3840x2160 at scale 2 is a 1920x1080 logical display, so the seam
        // starts at x = 1920 even though the panel reports 3840 pixels.
        let topology = Topology::new([
            display("retina", (3840, 2160), 2.0, (0, 0)),
            display("external", (2560, 1440), 1.0, (1920, 0)),
        ]);
        let crossed = topology
            .cross("retina", Edge::Right, 0.5)
            .expect("retina seam");
        assert_eq!(crossed.display.id, "external");
        // 540 points down the seam on a 1440 point tall display.
        assert!((crossed.along - 540.0 / 1440.0).abs() < 1e-9);
    }

    #[test]
    fn offset_neighbour_only_joins_the_seam_it_covers() {
        let topology = Topology::new([
            display("main", (1920, 1080), 1.0, (0, 0)),
            display("lower", (1280, 1024), 1.0, (1920, 300)),
        ]);
        // y = 54 is above the neighbour's top edge, so nothing continues there.
        assert!(topology.cross("main", Edge::Right, 0.05).is_none());
        let crossed = topology
            .cross("main", Edge::Right, 0.5)
            .expect("covered seam");
        assert_eq!(crossed.display.id, "lower");
        assert_eq!(crossed.edge, Edge::Left);
        assert!((crossed.along - (540.0 - 300.0) / 1024.0).abs() < 1e-9);
    }

    #[test]
    fn stacked_displays_cross_vertically() {
        let topology = Topology::new([
            display("top", (1920, 1080), 1.0, (0, 0)),
            display("bottom", (1920, 1440), 1.0, (0, 1080)),
        ]);
        let down = topology
            .cross("top", Edge::Bottom, 0.5)
            .expect("bottom seam");
        assert_eq!(down.display.id, "bottom");
        assert_eq!(down.edge, Edge::Top);
        let up = topology.cross("bottom", Edge::Top, 0.5).expect("top seam");
        assert_eq!(up.display.id, "top");
        assert_eq!(up.edge, Edge::Bottom);
    }

    #[test]
    fn corner_contacts_and_mirrors_are_not_neighbours() {
        let diagonal = Topology::new([
            display("main", (1920, 1080), 1.0, (0, 0)),
            display("corner", (1920, 1080), 1.0, (1920, 1080)),
        ]);
        assert!(diagonal.cross("main", Edge::Right, 1.0).is_none());
        assert!(diagonal.cross("main", Edge::Bottom, 1.0).is_none());

        let mirrored = Topology::new([
            display("main", (1920, 1080), 1.0, (0, 0)),
            display("mirror", (1920, 1080), 1.0, (0, 0)),
        ]);
        assert!(mirrored.cross("main", Edge::Right, 0.5).is_none());
        assert!(mirrored.cross("main", Edge::Left, 0.5).is_none());
    }

    #[test]
    fn motion_crossing_needs_the_edge_and_outward_movement() {
        let topology = side_by_side();
        assert!(topology
            .cross_from_motion("main", 0.5, 0.5, 0.01, 0.0)
            .is_none());
        let crossed = topology
            .cross_from_motion("main", 1.0, 0.5, 0.02, 0.0)
            .expect("edge crossing");
        assert_eq!(crossed.display.id, "right");
        // Pulling back inward never crosses, even while pinned at the edge.
        assert!(topology
            .cross_from_motion("main", 1.0, 0.5, -0.02, 0.0)
            .is_none());
    }

    #[test]
    fn corner_motion_follows_the_dominant_axis() {
        let topology = Topology::new([
            display("main", (1920, 1080), 1.0, (0, 0)),
            display("right", (1920, 1080), 1.0, (1920, 0)),
            display("bottom", (1920, 1080), 1.0, (0, 1080)),
        ]);
        let crossed = topology
            .cross_from_motion("main", 1.0, 1.0, 0.4, 0.05)
            .expect("dominant x");
        assert_eq!(crossed.display.id, "right");
        let crossed = topology
            .cross_from_motion("main", 1.0, 1.0, 0.05, 0.4)
            .expect("dominant y");
        assert_eq!(crossed.display.id, "bottom");
    }

    #[test]
    fn links_advertise_every_seam_with_the_neighbour_entry_edge() {
        let links = side_by_side().links();
        assert_eq!(links.len(), 2);
        let main = links.iter().find(|l| l.id == "main").expect("main");
        assert!(main.left.is_none());
        assert!(main.top.is_none() && main.bottom.is_none());
        let right = main.right.as_ref().expect("main right seam");
        assert_eq!(right.display, "right");
        assert_eq!(right.enter, Edge::Left);
        assert!((right.overlap_start - 0.0).abs() < 1e-9);
        assert!((right.overlap_end - 1.0).abs() < 1e-9);

        let other = links.iter().find(|l| l.id == "right").expect("right");
        assert_eq!(
            other.left.as_ref().expect("right left seam").display,
            "main"
        );
        assert_eq!(
            other.left.as_ref().expect("right left seam").enter,
            Edge::Right
        );
    }

    #[test]
    fn invalid_geometry_is_dropped_instead_of_poisoning_lookups() {
        let mut broken = display("broken", (1920, 1080), 0.0, (1920, 0));
        broken.scale = 0.0;
        let topology = Topology::new([display("main", (1920, 1080), 1.0, (0, 0)), broken]);
        assert_eq!(topology.links().len(), 1);
        assert!(topology.cross("main", Edge::Right, 0.5).is_none());
    }
}
